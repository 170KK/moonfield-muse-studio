"""Muse 生成引擎：用真实网页会话驱动 muse.ai 完成生图/生视频。

已验证流程：
  注入 cookie -> 打开 https://muse.ai/ -> 定位 textarea(placeholder=消息)
  -> Input.insertText 填入 -> 点「发送」
  -> 等待新的附件容器 [data-testid^=hatch-chat-attachment-presentation-]
  -> 从该容器内的 img/video 取 blob 字节 -> 落盘
"""
from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import http.client
import ipaddress
import mimetypes
import math
import urllib.error
import urllib.parse
import urllib.request
import json
import logging
import os
import re
import shutil
import struct
import socket
import subprocess
import tempfile
import threading
import time
import uuid
import unicodedata

from cdp import CDP, http_json
from proxy import HTTPProxyRelay, request_proxy_context

log = logging.getLogger("muse2api")

ATT_SEL = '[data-testid^="hatch-chat-attachment-presentation-"]'
# 参考素材上限对齐 muse.ai 网页端（maxFilesPerUpload=10 / maxFileSize=40 MiB /
# maxVideoDurationSeconds=120）。常量名沿用 *_IMAGES，但统计的是全部素材。
MAX_REFERENCE_IMAGES = 10
MAX_REFERENCE_IMAGE_BYTES = 40 * 1024 * 1024
MAX_REFERENCE_TOTAL_BYTES = 100 * 1024 * 1024
MAX_REFERENCE_VIDEO_SECONDS = 120
_MIB = 1024 * 1024

# 允许上传到 muse 输入框的素材类型 -> 落盘扩展名。
# 图片/视频/文档取自 muse 前端白名单；音频不在白名单里，但输入框接受，
# 且实测模型能读出 wav 的内容，所以一并放开。
REFERENCE_MIME_EXT = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif",
    "image/webp": ".webp", "image/heic": ".heic", "image/heif": ".heif",
    "image/avif": ".avif",
    "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm",
    "video/3gpp": ".3gp",
    "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/mp4": ".m4a",
    "audio/ogg": ".ogg", "audio/flac": ".flac", "audio/aac": ".aac",
    "audio/opus": ".opus",
    "application/pdf": ".pdf", "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
}
_MIME_ALIASES = {
    "image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg",
    "video/x-m4v": "video/mp4", "video/mov": "video/quicktime",
    "audio/mp3": "audio/mpeg", "audio/x-mp3": "audio/mpeg", "audio/mpeg3": "audio/mpeg",
    "audio/x-wav": "audio/wav", "audio/wave": "audio/wav", "audio/vnd.wave": "audio/wav",
    "audio/x-m4a": "audio/mp4", "audio/m4a": "audio/mp4", "audio/x-flac": "audio/flac",
    "audio/x-aac": "audio/aac", "audio/aacp": "audio/aac",
}
# 这些声明类型不可信，按文件头识别
_GENERIC_MIMES = {"", "application/octet-stream", "binary/octet-stream",
                  "application/binary", "application/unknown"}


def reference_kind(mime: str) -> str:
    """image / video / audio / document。"""
    head = (mime or "").split("/", 1)[0]
    return head if head in ("image", "video", "audio") else "document"


def _sniff_mime(data: bytes) -> str | None:
    """按文件头识别素材类型；识别不了返回 None。"""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio/wav"
    if data[4:8] == b"ftyp":
        brand = data[8:12]
        if brand == b"qt  ":
            return "video/quicktime"
        if brand in (b"M4A ", b"M4B "):
            return "audio/mp4"
        if brand in (b"heic", b"heix", b"hevc", b"heim", b"heis"):
            return "image/heic"
        if brand in (b"mif1", b"msf1", b"heif"):
            return "image/heif"
        if brand in (b"avif", b"avis"):
            return "image/avif"
        if brand.startswith(b"3g"):
            return "video/3gpp"
        return "video/mp4"
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm"
    if data.startswith(b"ID3") or data[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"):
        return "audio/mpeg"
    if data[:2] in (b"\xff\xf1", b"\xff\xf9"):
        return "audio/aac"
    if data.startswith(b"OggS"):
        return "audio/opus" if b"OpusHead" in data[:64] else "audio/ogg"
    if data.startswith(b"fLaC"):
        return "audio/flac"
    if data.startswith(b"%PDF"):
        return "application/pdf"
    return None


def _mp4_duration(data: bytes) -> float | None:
    """读 mp4/mov 的 moov/mvhd 时长（秒）；解析不了返回 None。"""
    def boxes(start: int, end: int):
        pos = start
        while pos + 8 <= end:
            size = int.from_bytes(data[pos:pos + 4], "big")
            kind = data[pos + 4:pos + 8]
            header = 8
            if size == 1 and pos + 16 <= end:
                size = int.from_bytes(data[pos + 8:pos + 16], "big")
                header = 16
            elif size == 0:
                size = end - pos
            if size < header or pos + size > end:
                return
            yield kind, pos + header, pos + size
            pos += size

    for kind, body, end in boxes(0, len(data)):
        if kind != b"moov":
            continue
        for sub, sbody, send in boxes(body, end):
            if sub != b"mvhd" or send - sbody < 20:
                continue
            if data[sbody] == 1:
                if send - sbody < 32:
                    return None
                scale = int.from_bytes(data[sbody + 20:sbody + 24], "big")
                duration = int.from_bytes(data[sbody + 24:sbody + 32], "big")
            else:
                scale = int.from_bytes(data[sbody + 12:sbody + 16], "big")
                duration = int.from_bytes(data[sbody + 16:sbody + 20], "big")
            return duration / scale if scale else None
    return None


def _webm_duration(data: bytes) -> float | None:
    """Read EBML Segment/Info duration; unknown or malformed metadata fails closed."""
    def vint(pos, end, keep_marker=False):
        if pos >= end or not data[pos]:
            raise ValueError("invalid EBML integer")
        width = 1
        while width <= 8 and not (data[pos] & (0x80 >> (width - 1))):
            width += 1
        if width > 8 or pos + width > end:
            raise ValueError("truncated EBML integer")
        value = int.from_bytes(data[pos:pos + width], "big")
        if not keep_marker:
            value &= (1 << (7 * width)) - 1
            if value == (1 << (7 * width)) - 1:
                value = None
        return value, pos + width

    def elements(start, end):
        while start < end:
            tag, pos = vint(start, end, True)
            size, body = vint(pos, end)
            stop = end if size is None else body + size
            if stop > end or stop <= start:
                raise ValueError("invalid EBML element size")
            yield tag, body, stop
            start = stop

    try:
        for tag, body, end in elements(0, len(data)):
            if tag != 0x18538067:  # Segment
                continue
            for tag, body, end in elements(body, end):
                if tag != 0x1549A966:  # Info
                    continue
                scale, duration = 1000000, None
                for tag, body, end in elements(body, end):
                    if tag == 0x2AD7B1 and 0 < end - body <= 8:
                        scale = int.from_bytes(data[body:end], "big")
                    elif tag == 0x4489 and end - body in (4, 8):
                        duration = struct.unpack(">f" if end - body == 4 else ">d", data[body:end])[0]
                return duration * scale / 1e9 if duration is not None and scale else None
    except (ValueError, struct.error):
        return None
    return None


# 决定账号生死的核心 cookie（缺失或过期 = 会话失效）
# hatch_sess 是登录凭据；hatch_vml 可由工作区签发，缺少不阻止导入
ESSENTIAL_COOKIES = ("hatch_sess",)


class MuseAuthError(RuntimeError):
    pass


class MuseGenerationError(RuntimeError):
    pass


class MuseProxyError(MuseGenerationError):
    """The account's configured proxy failed; this is not Cookie invalidation."""


class MuseSessionUnavailable(MuseGenerationError):
    """/api/session returned 200 without an assigned workspace.

    muse.ai may rotate hatch_sess / hatch_gw in that same response and revoke the old
    values, so the merged cookies are carried here and callers must keep using them.
    """

    def __init__(self, message: str, cookies: dict | None = None,
                 cookies_exp: dict | None = None, rotated: bool = False):
        super().__init__(message)
        self.cookies = cookies or {}
        self.cookies_exp = cookies_exp or {}
        self.rotated = rotated


class MuseModelRefusalError(MuseGenerationError):
    """Muse completed the turn with text instead of the requested media."""


class MuseNeedInputError(MuseModelRefusalError):
    """Muse 暂停生成并给出了选项或确认问题，等待用户选择/确认后在原线程继续。"""
    def __init__(self, message: str, *, thread_url: str = "", reply_text: str = "",
                 options: list[str] | None = None, account_id: str | None = None):
        super().__init__(message)
        self.thread_url = thread_url
        self.reply_text = reply_text or message
        self.options = list(options or [])
        self.account_id = account_id or ""


class RefImageSafetyError(MuseGenerationError):
    """A reference image source is forbidden by the configured input policy."""


class _RefImageHTTPHandler(urllib.request.HTTPHandler, urllib.request.HTTPSHandler):
    def __init__(self, address: str):
        super().__init__()
        self.address = address

    def _connection(self, host, connection_type, **kwargs):
        connection = connection_type(host, **kwargs)

        def create_connection(address, timeout, source_address):
            return socket.create_connection((self.address, address[1]), timeout, source_address)

        # Keep the original host for Host, TLS SNI and certificate validation;
        # only the socket destination is pinned to the checked address.
        connection._create_connection = create_connection
        return connection

    def http_open(self, req):
        return self.do_open(lambda host, **kw: self._connection(
            host, http.client.HTTPConnection, **kw), req)

    def https_open(self, req):
        return self.do_open(lambda host, **kw: self._connection(
            host, http.client.HTTPSConnection, **kw), req)


class _NoRefImageRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _open_public_ref_image(url: str):
    """Open one public HTTP(S) URL with DNS rebinding and redirect checks."""
    for _ in range(11):
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise RefImageSafetyError("参考图重定向仅允许有效的 http(s) URL")
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        addresses = socket.getaddrinfo(parsed.hostname, port, type=socket.SOCK_STREAM)
        checked = []
        for address in addresses:
            ip = ipaddress.ip_address(address[4][0])
            if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
                ip = ip.ipv4_mapped
            if not ip.is_global:
                raise RefImageSafetyError(
                    "参考图地址被拒绝：仅允许公网地址；如确需私网抓取，请显式设置 "
                    "MUSE2API_REF_IMAGE_PRIVATE_FETCH=1")
            checked.append(str(ip))
        if not checked:
            raise urllib.error.URLError("参考图域名未解析到地址")
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRefImageRedirect(),
            _RefImageHTTPHandler(checked[0]))
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        try:
            return opener.open(req, timeout=20)
        except urllib.error.HTTPError as exc:
            location = exc.headers.get("Location")
            if exc.code not in (301, 302, 303, 307, 308) or not location:
                raise
            exc.close()
            url = urllib.parse.urljoin(url, location)
    raise urllib.error.URLError("参考图重定向次数过多")


def _incremental_delta(sent: str, cur: str) -> str:
    """计算 DOM 文本的真实新增后缀，防止 muse.ai Markdown 渲染重排导致整段重复吐字。"""
    if not sent:
        return cur
    if cur.startswith(sent):
        return cur[len(sent):]
    # 1. 直接匹配末尾锚点
    for win in (48, 32, 20, 12, 6):
        if len(sent) >= win:
            anchor = sent[-win:]
            pos = cur.rfind(anchor)
            if pos >= 0:
                return cur[pos + win:]
    # 2. 若末尾几个字符因 Markdown 符号（如 [Link] 或 - 列表）被 DOM 微调，退后 offset 找稳定锚点
    for offset in (4, 8, 16, 28):
        for win in (32, 20, 12):
            if len(sent) >= win + offset:
                anchor = sent[-(win + offset):-offset]
                pos = cur.rfind(anchor)
                if pos >= 0:
                    already_emitted_after_anchor = offset
                    start = pos + win + already_emitted_after_anchor
                    return cur[start:] if start < len(cur) else ""
    if len(cur) > len(sent):
        return cur[len(sent):]
    return ""


def _windows_browser_job(proc):
    """只有号池持有这个匿名作业的句柄，进程异常退出也会清理专用 Chrome。"""
    import ctypes as ct
    from ctypes.wintypes import DWORD, HANDLE

    class ExtendedLimitInfo(ct.Structure):
        _fields_ = [
            ("time_limits", ct.c_int64 * 2), ("flags", DWORD),
            ("working_set", ct.c_size_t * 2), ("active_limit", DWORD),
            ("affinity", ct.c_size_t), ("priority", DWORD), ("scheduling", DWORD),
            ("io_counters", ct.c_uint64 * 6), ("memory_limits", ct.c_size_t * 4),
        ]

    kernel = ct.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = HANDLE
    handle = kernel.CreateJobObjectW(None, None)
    if not handle:
        raise ct.WinError(ct.get_last_error())
    job = subprocess.Handle(handle)
    limits = ExtendedLimitInfo()
    limits.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not (kernel.SetInformationJobObject(HANDLE(job), 9, ct.byref(limits), ct.sizeof(limits))
            and kernel.AssignProcessToJobObject(HANDLE(job), HANDLE(proc._handle))):
        error = ct.WinError(ct.get_last_error())
        job.Close()
        raise error
    return job


class MuseEngine:
    def __init__(self, cfg):
        self.cfg = cfg
        self.proc: subprocess.Popen | None = None
        self._browser_job = None
        self.browser: CDP | None = None
        self._local = threading.local()
        self._start_lock = threading.Lock()
        self._active_contexts: set[str] = set()
        self._idle_chat_contexts = {}
        self._contexts_lock = threading.Lock()
        self._proxy_relays: set[HTTPProxyRelay] = set()
        self._download_dirs: set[str] = set()
        self.proxy_resolver = None
        self._last_http_renew: dict[str, float] = {}
        self._log = None
        os.makedirs(cfg.profile_dir, exist_ok=True)

    def _ensure_local(self):
        local = getattr(self, "_local", None)
        if local is None:
            local = threading.local()
            self._local = local
        return local

    @property
    def page(self) -> CDP | None:
        return getattr(self._ensure_local(), "page", None)

    @page.setter
    def page(self, val: CDP | None):
        self._ensure_local().page = val

    @property
    def current_acc_id(self) -> str | None:
        return getattr(self._ensure_local(), "current_acc_id", None)

    @current_acc_id.setter
    def current_acc_id(self, val: str | None):
        self._ensure_local().current_acc_id = val

    @property
    def current_context_id(self) -> str | None:
        return getattr(self._ensure_local(), "current_context_id", None)

    @current_context_id.setter
    def current_context_id(self, val: str | None):
        self._ensure_local().current_context_id = val

    # ---------------- 浏览器生命周期 ----------------
    def _debug_url(self):
        return f"http://127.0.0.1:{self.cfg.cdp_port}/json/version"

    def start(self):
        with self._start_lock:
            if self.proc and self.proc.poll() is None and self.browser:
                return
            env = dict(os.environ)
            env.setdefault("HOME", self.cfg.home_dir)
            env["PATH"] = (self.cfg.extra_path + os.pathsep + env.get("PATH", "")) if self.cfg.extra_path else env.get("PATH", "")
            args = [
                self.cfg.chromium,
                "--headless=new", "--no-sandbox", "--disable-gpu",
                "--disable-quic",
                "--disable-dev-shm-usage", "--disable-background-networking",
                "--no-first-run", "--no-default-browser-check",
                "--mute-audio",
                "--window-size=1440,2400",
                f"--remote-debugging-port={self.cfg.cdp_port}",
                "--remote-allow-origins=*",
                f"--user-data-dir={self.cfg.profile_dir}",
                "about:blank",
            ]
            # Windows 只管理本实例创建的进程，不能接管其他程序或旧版未静音的浏览器。
            if self._browser_job is not None:
                self._browser_job.Close()
                self._browser_job = None
            if os.name == "nt":
                with socket.socket() as check:
                    check.settimeout(0.3)
                    if check.connect_ex(("127.0.0.1", self.cfg.cdp_port)) == 0:
                        raise MuseGenerationError(f"生成浏览器端口 {self.cfg.cdp_port} 已占用，未接管其他浏览器")
            elif not self.proc:
                try:
                    v = http_json(self._debug_url(), timeout=1)
                    if v and "webSocketDebuggerUrl" in v:
                        self.browser = CDP(v["webSocketDebuggerUrl"], timeout=180)
                        return
                except Exception:
                    pass

            # 清理残留锁
            for lock_name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
                lp = os.path.join(self.cfg.profile_dir, lock_name)
                if os.path.exists(lp) or os.path.islink(lp):
                    try:
                        os.unlink(lp)
                    except Exception:
                        pass

            os.makedirs(self.cfg.data_dir, exist_ok=True)
            self._log = open(os.path.join(self.cfg.data_dir, "chromium.log"), "ab", buffering=0)
            cwd_dir = self.cfg.home_dir if (self.cfg.home_dir and os.path.isdir(self.cfg.home_dir)) else None
            self.proc = subprocess.Popen(args, stdout=self._log, stderr=subprocess.STDOUT,
                                         env=env, cwd=cwd_dir)
            if os.name == "nt":
                try:
                    self._browser_job = _windows_browser_job(self.proc)
                except OSError as exc:
                    self.proc.terminate()
                    self.proc.wait(timeout=5)
                    self.proc = None
                    raise MuseGenerationError(f"无法绑定生成浏览器的退出清理：{exc}") from exc
            last = None
            for _ in range(90):
                if self.proc.poll() is not None:
                    raise MuseGenerationError("生成浏览器在启动期间退出")
                try:
                    v = http_json(self._debug_url(), timeout=2)
                    self.browser = CDP(v["webSocketDebuggerUrl"], timeout=180)
                    return
                except Exception as exc:  # noqa: BLE001
                    last = exc
                    time.sleep(1)
            raise MuseGenerationError(f"Chromium 启动失败: {last}")

    def stop(self):
        with self._start_lock:
            self._close_page()
            if self.browser:
                with self._contexts_lock:
                    for ctx_id in list(self._active_contexts):
                        try:
                            self.browser.send("Target.disposeBrowserContext", {"browserContextId": ctx_id})
                        except Exception:
                            pass
                    self._active_contexts.clear()
                    self._idle_chat_contexts.clear()
                try:
                    self.browser.close()
                except Exception:
                    pass
                self.browser = None
            if self.proc and self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=10)
                except Exception:  # noqa: BLE001
                    self.proc.kill()
            self.proc = None
            if self._browser_job is not None:
                self._browser_job.Close()
                self._browser_job = None
            with self._contexts_lock:
                relays = list(self._proxy_relays)
                self._proxy_relays.clear()
            for relay in relays:
                relay.close()
            with self._contexts_lock:
                download_dirs = list(self._download_dirs)
                self._download_dirs.clear()
            for directory in download_dirs:
                shutil.rmtree(directory, ignore_errors=True)

    # ---------------- 页面 ----------------
    @property
    def download_dir(self) -> str:
        return getattr(self._ensure_local(), "download_dir", None) or self.cfg.download_dir

    def _new_download_dir(self) -> str:
        os.makedirs(self.cfg.download_dir, exist_ok=True)
        directory = tempfile.mkdtemp(prefix="context-", dir=self.cfg.download_dir)
        self._ensure_local().download_dir = directory
        with self._contexts_lock:
            self._download_dirs.add(directory)
        return directory

    def _close_page(self):
        """关闭当前线程专属的页面并销毁隔离的 BrowserContext，彻底释放内存与 Session。"""
        p = self.page
        ctx_id = self.current_context_id
        if p:
            try:
                p.close()
            except Exception:
                pass
            self.page = None
        if ctx_id and self.browser:
            try:
                self.browser.send("Target.disposeBrowserContext", {"browserContextId": ctx_id})
            except Exception:
                pass
            with self._contexts_lock:
                self._active_contexts.discard(ctx_id)
            self.current_context_id = None
        self.current_acc_id = None
        local = self._ensure_local()
        relay = getattr(local, "proxy_relay", None)
        if relay:
            relay.close()
            with self._contexts_lock:
                self._proxy_relays.discard(relay)
            local.proxy_relay = None
        local.proxy_config = None
        directory = getattr(local, "download_dir", None)
        if directory:
            shutil.rmtree(directory, ignore_errors=True)
            with self._contexts_lock:
                self._download_dirs.discard(directory)
            local.download_dir = None

    def _open_page(self, proxy: dict | None = None):
        """Create an isolated account context; never fall back to shared cookies."""
        if not self.browser:
            error = MuseProxyError if proxy else MuseGenerationError
            raise error("浏览器未连接，无法创建独立账号会话；未回退共享标签页")
        page = None
        try:
            if proxy:
                relay = HTTPProxyRelay(proxy)
                self._ensure_local().proxy_relay = relay
                with self._contexts_lock:
                    self._proxy_relays.add(relay)
                res = self.browser.send("Target.createBrowserContext", {
                    "proxyServer": relay.url,
                    "proxyBypassList": "<-loopback>",
                })
            else:
                res = self.browser.send("Target.createBrowserContext")
            ctx_id = res.get("result", {}).get("browserContextId")
            if not ctx_id:
                raise MuseGenerationError("Chromium 未返回独立上下文 ID")
            self.current_context_id = ctx_id
            with self._contexts_lock:
                self._active_contexts.add(ctx_id)
            t_res = self.browser.send("Target.createTarget", {
                "url": "about:blank", "browserContextId": ctx_id,
            })
            target_id = t_res.get("result", {}).get("targetId")
            if not target_id:
                raise MuseGenerationError("Chromium 未返回独立页面 ID")
            ws_url = f"ws://127.0.0.1:{self.cfg.cdp_port}/devtools/page/{target_id}"
            page = CDP(ws_url, timeout=180)
            page.send("Network.enable")
            page.send("Page.enable")
            page.send("Runtime.enable")
            page.send("Browser.setDownloadBehavior", {
                "behavior": "allow", "downloadPath": self._new_download_dir(),
                "browserContextId": ctx_id,
            })
            return page
        except Exception:
            if page:
                try:
                    page.close()
                except Exception:
                    pass
            self._close_page()
            error = MuseProxyError if proxy else MuseGenerationError
            raise error("无法创建该账号的独立浏览器会话；未回退共享标签页或直连") from None

    @staticmethod
    def renew_session_http(cookies: dict, expires: dict | None = None,
                           wake_vm: bool = True, proxy: dict | None = None) -> dict:
        """直接调用 muse.ai/api/session 续签 hatch_vml (+48h) / hatch_sess (+30d) / hatch_gw (+1y)，
        并按需调用 /api/hatch/vm/wake 唤醒云端工作区 VM。"""
        import requests
        with request_proxy_context(proxy) as proxy_options:
            cur_cookies = dict(cookies or {})
            cur_exp = dict(expires or {})
            headers = {
                "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
                "Origin": "https://muse.ai",
                "Referer": "https://muse.ai/thread/new",
                "Sec-Fetch-Site": "same-origin",
                "Sec-Fetch-Mode": "cors",
                "Sec-Fetch-Dest": "empty",
                "Cookie": "; ".join(f"{k}={v}" for k, v in cur_cookies.items() if v),
            }
            try:
                r = requests.get("https://muse.ai/api/session", headers=headers,
                                 timeout=12, allow_redirects=False, **proxy_options)
            except requests.RequestException as exc:
                # 不回显请求内容：异常可能包含带凭据的代理 URL。
                if proxy:
                    raise MuseProxyError(
                        f"账号代理请求失败 ({type(exc).__name__})；请检查代理连接或认证，未回退直连") from None
                raise MuseGenerationError(
                    f"/api/session 网络请求失败 ({type(exc).__name__})；请检查服务器网络/代理后重试") from None
            if proxy and r.status_code == 407:
                raise MuseProxyError("账号代理认证失败 (HTTP 407)，请检查代理用户名和密码")
            if r.status_code == 401:
                raise MuseAuthError("会话认证失败 (/api/session HTTP 401)，请在官网确认登录后重新导入 cookie")
            if r.status_code != 200:
                hint = ("访问被拒绝，请检查服务器出口/地区/访问限制；不能据此判定 Cookie 失效"
                        if r.status_code == 403 else "上游请求未成功，请稍后重试并检查服务器网络")
                raise MuseGenerationError(f"/api/session HTTP {r.status_code}：{hint}")
            try:
                sj = r.json()
            except ValueError:
                raise MuseGenerationError("/api/session HTTP 200 返回非 JSON；会话状态未确认") from None
            if not isinstance(sj, dict):
                raise MuseGenerationError("/api/session HTTP 200 未返回 assigned 会话；请在官网检查账号/工作区状态")
            # A genuine session answer may rotate credentials even when no workspace is
            # assigned. Harvest Set-Cookie before evaluating the workspace status.
            rotated = False
            for c in r.cookies:
                if c.value:
                    if cur_cookies.get(c.name) != c.value:
                        rotated = True
                    cur_cookies[c.name] = c.value
                if c.expires:
                    cur_exp[c.name] = int(float(c.expires))
            if sj.get("status") != "assigned":
                status = sj.get("status")
                raise MuseSessionUnavailable(
                    f"/api/session HTTP 200 未返回 assigned 会话（status={status}）；"
                    f"工作区暂未分配，已保留 muse.ai 轮换下发的新 cookie",
                    cur_cookies, cur_exp, rotated)
            vm_id = sj.get("vm_id")
            vm_state = sj.get("vm_state")
            wake_ok = False
            wake_requested = False
            if wake_vm and vm_id and vm_state != "DISABLED":
                try:
                    headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cur_cookies.items() if v)
                    rw = requests.post("https://muse.ai/api/hatch/vm/wake", headers=headers, json={
                        "vm_id": vm_id,
                        "retry_count": 0,
                        "connect_attempt_id": str(uuid.uuid4()),
                    }, timeout=8, allow_redirects=False, **proxy_options)
                    if proxy and rw.status_code == 407:
                        raise MuseProxyError("账号代理认证失败 (HTTP 407)，未完成 VM 唤醒")
                    wake_requested = rw.status_code == 200
                    for c in rw.cookies:
                        if c.value:
                            cur_cookies[c.name] = c.value
                        if c.expires:
                            cur_exp[c.name] = int(float(c.expires))
                    headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cur_cookies.items() if v)
                    if wake_requested:
                        # HTTP 200 acknowledges the request; only session state confirms the VM woke.
                        verify = requests.get("https://muse.ai/api/session", headers=headers,
                                              timeout=12, allow_redirects=False, **proxy_options)
                        if proxy and verify.status_code == 407:
                            raise MuseProxyError("账号代理认证失败 (HTTP 407)，未完成 VM 状态确认")
                        for c in verify.cookies:
                            if c.value:
                                cur_cookies[c.name] = c.value
                            if c.expires:
                                cur_exp[c.name] = int(float(c.expires))
                        if verify.status_code == 200:
                            verified_session = verify.json()
                            if isinstance(verified_session, dict) and verified_session.get("status") == "assigned":
                                vm_state = verified_session.get("vm_state") or vm_state
                                wake_ok = vm_state == "RUNNING"
                except MuseProxyError:
                    raise
                except requests.RequestException as exc:
                    if proxy:
                        raise MuseProxyError(
                            f"经账号代理唤醒或确认 VM 失败 ({type(exc).__name__})；未回退直连") from None
                except Exception:
                    pass
            return {
                "ok": sj.get("status") == "assigned",
                "status": sj.get("status"),
                "vm_id": vm_id,
                "replaced_vm_id": sj.get("replaced_vm_id"),
                "vm_state": vm_state,
                "wake_ok": wake_ok,
                "wake_requested": wake_requested,
                "cookies": cur_cookies,
                "cookies_exp": cur_exp,
            }

    def _apply_cookies(self, page: CDP, cookies: dict, expires: dict | None = None):
        """注入 cookie。彻底清空旧账号 cookie 保证隔离，且绝不传入过去时间的 expires 防止 Chromium 丢弃 hatch_vml。"""
        try:
            page.send("Network.clearBrowserCookies")
        except Exception:
            pass
        now = time.time()
        for name, value in cookies.items():
            if not value:
                continue
            exp = (expires or {}).get(name)
            try:
                exp_val = float(exp) if exp and float(exp) > now + 3600 else (now + 7 * 86400)
            except (TypeError, ValueError):
                exp_val = now + 7 * 86400
            for dom in (".muse.ai", "muse.ai"):
                params = {
                    "name": name,
                    "value": value,
                    "domain": dom,
                    "path": "/",
                    "secure": True,
                    "expires": exp_val,
                }
                try:
                    page.send("Network.setCookie", params)
                except Exception:  # noqa: BLE001
                    pass

    def read_cookies(self) -> dict[str, dict]:
        """从当前页面读回 cookie（**包含 httpOnly**，这是网页 JS 做不到的）。

        返回 {name: {"value":..., "expires": unix秒 或 -1}}。
        用途：muse.ai 在访问时会续期部分 cookie，生成完读回来写进账号池，
        账号就不容易过期。
        """
        if not self.page:
            return {}
        try:
            msg = self.page.send("Network.getCookies",
                                 {"urls": [self.cfg.site_url]}, timeout=20)
        except Exception:  # noqa: BLE001
            return {}
        out: dict[str, dict] = {}
        for c in (msg.get("result", {}).get("cookies") or []):
            name = c.get("name")
            if not name:
                continue
            try:
                exp = int(float(c.get("expires", -1)))
            except (TypeError, ValueError):
                exp = -1
            out[name] = {"value": c.get("value", ""), "expires": exp}
        return out

    def _wait_ws_ready(self, page: CDP, timeout: float = 15.0) -> bool:
        """等待 muse.ai 页面完成 React hydration 且不再处于 Connecting... 状态。"""
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                st = page.js("""(function(){
                    if (!document.querySelector('textarea')) return 'no-ta';
                    var h = document.querySelector('[data-hatch-shell-hydration-state]');
                    if (h && h.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') return 'hydrating';
                    if ((!h || (!ALLOW_HYDRATED_CHAT && location.pathname !== '/thread/new')) && document.readyState !== 'complete') return 'loading';
                    var b = document.body ? (document.body.innerText || '') : '';
                    if (b.indexOf('Connecting...') !== -1) return 'connecting';
                    // Empty composers may not render Send until text has been entered.
                    if (document.querySelector('textarea').disabled) return 'input-disabled';
                    return 'ready';
                })()""".replace("ALLOW_HYDRATED_CHAT", json.dumps(bool(getattr(self._ensure_local(), "chat_completion", False)))))
                if st == "ready":
                    return True
            except Exception:
                pass
            time.sleep(0.1)
        return False

    def reset_thread(self, for_chat: bool = False):
        """关闭残留弹窗并确保处于干净会话且 WebSocket 已就绪。
        对于纯文本对话（for_chat=True），若当前热页面无附件、无卡死且气泡数较少，直接复用现有热连接以实现 2s 级秒回。"""
        if not self.page:
            return
        try:
            needs_nav = self.page.js("""(function(forChat){
                var d = document.querySelector('[role="dialog"]');
                if (d) {
                    var b = d.querySelector('button[aria-label*="close" i], button');
                    if (b) b.click();
                }
                var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
                var bubbleCount = scope ? scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').length : 0;
                var hasAtts = document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').length > 0;
                var hasStop = !!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
                    || document.querySelector('button[aria-label*="Stop" i]')
                    || document.querySelector('button[aria-label*="停止"]'));
                var bodyTxt = document.body ? (document.body.innerText || '') : '';
                var hasStuck = bodyTxt.indexOf('Still sending') !== -1 || bodyTxt.indexOf('Connecting...') !== -1;
                if (hasStop || hasStuck || hasAtts) return true;
                if (forChat) {
                    return bubbleCount >= 24;
                }
                return (window.location.pathname !== '/thread/new') || bubbleCount > 0;
            })(%s)""" % ("true" if for_chat else "false"))
            if needs_nav:
                self.page.send("Page.navigate", {"url": "https://muse.ai/thread/new"})
                t_end = time.time() + 10.0
                while time.time() < t_end:
                    time.sleep(0.08)
                    ready = self.page.js("""(function(){
                        return document.readyState === 'complete'
                            && !!document.querySelector('textarea')
                            && document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').length === 0;
                    })()""")
                    if ready:
                        break
                self._wait_ws_ready(self.page, timeout=12.0)
        except Exception:
            pass

    # Set by the app: persist cookies that muse.ai rotated during an engine-side renewal.
    cookie_sink = None

    def _report_rotated_cookies(self, account_id, cookies: dict, expires: dict | None):
        sink = self.cookie_sink
        if not (sink and account_id and cookies):
            return
        try:
            sink(account_id, dict(cookies), dict(expires or {}))
        except Exception as e:  # noqa: BLE001
            log.warning("保存轮换后的 cookie 失败 %s: %s", account_id, e)

    def ensure_page(self, cookies: dict, expires: dict | None = None, account_id: str | None = None,
                    target_url: str | None = None):
        nav_url = target_url if (target_url and target_url.startswith("https://muse.ai/thread/")) else "https://muse.ai/thread/new"
        resolver = getattr(self, "proxy_resolver", None)
        local = self._ensure_local()
        # A lease snapshots routing; a concurrent config edit must never change its exit.
        proxy = copy.deepcopy(local.proxy_snapshot if hasattr(local, "proxy_snapshot")
                              else resolver(account_id) if resolver and account_id else None)
        if (self.page is not None
                and getattr(self._ensure_local(), "proxy_config", None) == proxy
                and (account_id is None or getattr(self, "current_acc_id", None) == account_id)):
            try:
                cur_href = self.page.js("location.href || ''") or ""
                if target_url and cur_href.split("?")[0].rstrip("/") != nav_url.split("?")[0].rstrip("/"):
                    self.page.send("Page.navigate", {"url": nav_url})
                    if self._wait_ws_ready(self.page, timeout=self.cfg.login_wait):
                        return self.page
                elif self.page.js("!!document.querySelector('textarea')") and self._wait_ws_ready(self.page, timeout=8.0):
                    return self.page
            except Exception:
                pass
        self._close_page()
        # 仅当距离上次 HTTP 续签超过 10 分钟时才在主链路调用 /api/session，避免每次切号重复阻塞
        last_map = getattr(self, "_last_http_renew", None)
        if last_map is None:
            last_map = {}
            self._last_http_renew = last_map
        now_ts = time.time()
        if not account_id or (now_ts - last_map.get(account_id, 0) > 600):
            try:
                renewed = self.renew_session_http(cookies, expires, wake_vm=True,
                                                  **({"proxy": proxy} if proxy else {}))
                if renewed.get("cookies"):
                    cookies = renewed["cookies"]
                if renewed.get("cookies_exp"):
                    expires = renewed["cookies_exp"]
                if account_id:
                    last_map[account_id] = now_ts
            except (MuseAuthError, MuseProxyError):
                raise
            except MuseSessionUnavailable as e:
                if e.cookies:
                    cookies = e.cookies
                    expires = e.cookies_exp or expires
                    if e.rotated:
                        self._report_rotated_cookies(account_id, cookies, expires)
                if account_id:
                    last_map[account_id] = now_ts
                log.warning("预续签 /api/session 未分配工作区（继续用%s cookie 加载页面）: %s",
                            "轮换后的新" if e.rotated else "现有", e)
            except Exception as e:
                log.warning("预续签 /api/session 失败（继续尝试浏览器加载）: %s", e)

        page = self._open_page(proxy=proxy) if proxy else self._open_page()
        self.page = page  # Cleanup must also own pages that never become ready.
        self._ensure_local().proxy_config = proxy
        self._apply_cookies(page, cookies, expires)
        page.send("Page.navigate", {"url": nav_url})
        if self._wait_ws_ready(page, timeout=self.cfg.login_wait):
            self.current_acc_id = account_id
            return page
        try:
            body = (page.js("document.body ? document.body.innerText.slice(0,1200) : ''") or "").lower()
        except Exception:
            body = ""
        self._close_page()
        if proxy and re.search(r"err_(?:proxy|tunnel)|proxy authentication|代理认证失败", body, re.I):
            raise MuseProxyError("账号代理浏览器连接失败，请检查节点或认证；未回退直连")
        if "connecting..." in body:
            raise MuseGenerationError("页面网关连接超时 (Connecting...)，正在自动切换账号")
        # Distinguish an expired session from a page that never became ready.
        if re.search(r"log in|sign in|create an account|登录|use another account", body):
            raise MuseAuthError("会话已被 muse.ai 登出（可能被其它登录挤掉或触发风控），"
                                "请用浏览器扩展重新导入 cookie")
        raise MuseGenerationError("muse.ai 页面加载超时（未出现聊天输入框），请检查服务器网络后重试；未确认会话失效")

    def close_current_page(self):
        """显式释放当前线程所持有的页面和隔离上下文。"""
        self._close_page()

    def park_chat_context(self, account_id):
        """Keep the isolated browser cache, closing the completed conversation tab."""
        local = self._ensure_local()
        if not self.page or self.current_acc_id != account_id or not self.current_context_id:
            return
        target = self.page.send("Target.getTargetInfo")["result"]["targetInfo"]["targetId"]
        if not self.browser.send("Target.closeTarget", {"targetId": target})["result"]["success"]:
            return
        self.page.close()
        self.page = None
        with self._contexts_lock:
            if account_id in self._idle_chat_contexts or len(self._idle_chat_contexts) >= 4:
                return  # The worker's normal cleanup disposes this context.
            self._idle_chat_contexts[account_id] = (
                self.current_context_id, local.proxy_config, getattr(local, "proxy_relay", None),
                getattr(local, "download_dir", None),
            )
            self.current_context_id = self.current_acc_id = None
            local.proxy_config = local.proxy_relay = local.download_dir = None

    def resume_chat_context(self, account_id, cookies, expires):
        with self._contexts_lock:
            cached = self._idle_chat_contexts.pop(account_id, None)
        if cached is None:
            return
        local = self._ensure_local()
        self.current_context_id, local.proxy_config, local.proxy_relay, local.download_dir = cached
        try:
            if local.proxy_config == getattr(local, "proxy_snapshot", None):
                target = self.browser.send("Target.createTarget", {
                    "url": "about:blank", "browserContextId": self.current_context_id,
                })["result"]["targetId"]
                self.page = CDP(f"ws://127.0.0.1:{self.cfg.cdp_port}/devtools/page/{target}")
                self.page.send("Network.enable")
                self.page.send("Page.enable")
                self.page.send("Runtime.enable")
                self._apply_cookies(self.page, cookies, expires)
                self.page.send("Page.navigate", {"url": "https://muse.ai/thread/new"})
                if (self._wait_ws_ready(self.page, self.cfg.login_wait)
                        and self.page.js("location.origin + location.pathname") == "https://muse.ai/thread/new"
                        and self.page.js("document.querySelectorAll('div[class*=\"hatch-chat-groupable-bubble\"]').length") == 0):
                    self.current_acc_id = account_id
                    return
        except Exception as exc:
            log.warning("Warm chat context unavailable: %s", type(exc).__name__)
        self._close_page()

    def refresh(self, cookies: dict, expires: dict | None = None, account_id: str | None = None):
        self._close_page()
        return self.ensure_page(cookies, expires, account_id=account_id)

    # ---------------- 额度查询（Settings 面板） ----------------
    # muse.ai 的额度在底部 Settings 菜单 → Settings 项 → 设置面板的
    # General → Usage 区块里，形如：
    #   Free plan
    #   Weekly limit resets on Sep 30
    #   1% used
    #   Additional tokens / Never expires / 0% used (2B tokens left)
    def _click_point(self, x: int, y: int):
        for t in ("mousePressed", "mouseReleased"):
            self.page.send("Input.dispatchMouseEvent",
                           {"type": t, "x": x, "y": y,
                            "button": "left", "clickCount": 1})

    _CLICK_JS = (
        "(function(){var sel=%s;"
        "var b=[...document.querySelectorAll(sel)]"
        ".filter(function(x){return x.offsetParent!==null;})[0];"
        "if(!b)return null;var r=b.getBoundingClientRect();"
        "return JSON.stringify({x:Math.round(r.x+r.width/2),"
        "y:Math.round(r.y+r.height/2)});})()")

    _QUOTA_SETTINGS_JS = r"""(() => {
        const visible = e => e.getClientRects().length > 0
            && getComputedStyle(e).visibility !== 'hidden';
        const labels = ['Settings', '設定', '设置'];
        const b = [...document.querySelectorAll('[data-testid="hatch-dock-more"]')].find(visible)
            || [...document.querySelectorAll('button,[role=button]')].find(e =>
                visible(e) && labels.includes((e.getAttribute('aria-label') || '').trim()));
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});
    })()"""

    _QUOTA_MENU_JS = r"""(() => {
        const visible = e => e.getClientRects().length > 0
            && getComputedStyle(e).visibility !== 'hidden';
        const labels = ['Settings', '設定', '设置'];
        const exact = e => labels.includes((e.textContent || '').trim());
        // Menu items include a shortcut suffix (for example 設定Ctrl+,).
        const b = [...document.querySelectorAll('[role=menuitem]')].find(e =>
            visible(e) && (exact(e) || [...e.querySelectorAll('span,div')].some(exact)))
            || [...document.querySelectorAll('[role=menu] button,[role=menu] span,[role=menu] div')]
                .find(e => visible(e) && exact(e));
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});
    })()"""

    _QUOTA_DIALOG_JS = r"""(() => {
        const d = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')]
            .find(e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden');
        return d ? (d.innerText || '') : '';
    })()"""

    def _quota_click(self, expr: str, error: str, timeout: float = 8.0):
        deadline = time.monotonic() + timeout
        while True:
            raw = self.page.js(expr)
            if raw:
                pt = json.loads(raw)
                self._click_point(pt['x'], pt['y'])
                return
            if time.monotonic() >= deadline:
                raise MuseGenerationError(error)
            time.sleep(0.15)

    def _dismiss_quota_ui(self):
        # A failed lookup can leave a menu open; clean up menus and dialogs.
        for _ in range(2):
            for typ in ('keyDown', 'keyUp'):
                self.page.send('Input.dispatchKeyEvent',
                               {'type': typ, 'key': 'Escape', 'code': 'Escape',
                                'windowsVirtualKeyCode': 27, 'nativeVirtualKeyCode': 27})
            time.sleep(0.1)  # Let the UI finish closing before the next interaction.

    def quota(self, cookies: dict, expires: dict | None = None,
              account_id: str | None = None) -> dict:
        """Read one account's quota in a fresh, disposable browser context."""
        # Muse's Settings menu can remain in a half-closed React state after a read.
        # A disposable context is slower, but prevents consecutive reads from
        # inheriting stale UI and keeps account cookies strictly isolated.
        self._close_page()
        try:
            self.ensure_page(cookies, expires, account_id=account_id)
            self._quota_click(self._QUOTA_SETTINGS_JS, '找不到设置入口（Settings／設定／设置）')
            self._quota_click(self._QUOTA_MENU_JS, '设置菜单未出现可识别的设置项')
            deadline = time.monotonic() + 12.0
            while True:
                parsed = self._parse_quota(self.page.js(self._QUOTA_DIALOG_JS) or '')
                if parsed['found']:
                    return parsed
                if time.monotonic() >= deadline:
                    raise MuseGenerationError('额度面板未读到有效用量；旧缓存未覆盖')
                time.sleep(0.2)
        finally:
            self._close_page()

    @staticmethod
    def _parse_quota(txt: str) -> dict:
        """Parse English, traditional Chinese and simplified Chinese usage text."""
        normalized = unicodedata.normalize('NFKC', txt or '')
        lines = [ln.strip() for ln in normalized.splitlines() if ln.strip()]
        # Avoid unrelated account/profile text before the Usage section.
        start = next((i + 1 for i, ln in enumerate(lines)
                      if ln.lower() in ('usage', '用量', '使用量')), 0)
        lines = lines[start:]
        end = next((i for i, ln in enumerate(lines)
                    if ln.lower() in ('language', '语言', '語言')), len(lines))
        lines = lines[:end]
        out: dict = {'raw': '\n'.join(lines[:40])}
        for ln in lines:
            if re.fullmatch(r'.{1,60}?(?:\s+plan|計劃|计划|方案)', ln, re.I):
                out['plan'] = ln
                break
        text = '\n'.join(lines)
        reset = re.search(r'Weekly limit resets? on ([^\n]+)', text, re.I)
        if not reset:
            reset = re.search(
                r'(?:每(?:週|周|星期)|週|周)(?:上限|限額|限额|額度|额度)'
                r'(?:會|会|將|将)?(?:於|于|在)\s*([^\n]+?)\s*(?:重設|重置)', text)
        if reset:
            out['weekly_reset'] = reset.group(1).strip()

        extra_at = next((i for i, ln in enumerate(lines) if re.match(
            r'^(?:(?:Additional|Extra)\s+tokens|(?:額外|额外)(?:的)?(?:符元|符記|代幣|代币|令牌|憑證|凭证|tokens))',
            ln, re.I)), len(lines))

        def percentage(line):
            m = re.search(r'(\d+(?:\.\d+)?)\s*%\s*(?:used\b|已(?:使)?用)', line, re.I)
            if not m:
                m = re.search(r'已(?:使)?用\s*(\d+(?:\.\d+)?)\s*%', line)
            if not m:
                return None
            value = float(m.group(1))
            if not 0 <= value <= 100:
                return None
            return int(value) if value.is_integer() else value

        for ln in lines[:extra_at]:
            value = percentage(ln)
            if value is not None:
                out['weekly_used_pct'] = value
                break
        for ln in lines[extra_at:]:
            value = percentage(ln)
            if value is not None:
                out['extra_used_pct'] = value
                left = re.search(r'\(([^)]+)\)', ln)
                if left:
                    out['extra_left'] = left.group(1).strip()
                break
        if re.search(r'Never expires|永不過期|永不过期', text, re.I):
            out['extra_expires'] = 'never'
        # A plan label alone is not a successful quota read. Preserve old cache.
        out['found'] = 'weekly_used_pct' in out
        return out

    # ---------------- 附件（生成结果） ----------------
    _ATT_JS = (
        "(function(){"
        "var list = []; var seen = new Set();"
        "var userBubbles = [].slice.call(document.querySelectorAll('[class*=\"user-bubble\"], [data-testid*=\"user-message\"]'))"
        ".filter(function(b){ return !/agent-bubble/.test(b.className || ''); });"
        "var lastUser = userBubbles.length ? userBubbles[userBubbles.length - 1] : null;"
        "function addEl(el, tid){"
        "  if(!el || seen.has(el)) return;"
        "  seen.add(el);"
        "  if(el.closest('form, [class*=\"user-bubble\"], [data-testid*=\"user-message\"]')) return;"
        "  var v = el.querySelector('video') || (el.tagName === 'VIDEO' ? el : null);"
        "  var aud = el.querySelector('audio') || (el.tagName === 'AUDIO' ? el : null);"
        "  var img = el.querySelector('img') || (el.tagName === 'IMG' ? el : null);"
        "  var isVid = (tid || '').includes('video') || !!v;"
        "  var isAud = !isVid && ((tid || '').includes('audio') || !!aud);"
        "  var primary = isVid ? (v || img) : isAud ? aud : (img || v || aud);"
        "  var src = primary ? (primary.currentSrc || primary.src || '') : '';"
        "  var afterLastUser = !lastUser || !!(lastUser.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);"
        "  if(src && !seen.has(src)){"
        "    seen.add(src);"
        "    list.push({"
        "      tid: tid || el.getAttribute('data-testid') || (isVid ? 'video' : isAud ? 'audio' : 'image'),"
        "      hasVideo: !!v,"
        "      hasAudio: !!aud,"
        "      hasImg: !!img,"
        "      afterLastUser: afterLastUser,"
        "      src: src,"
        "      vSrc: v ? (v.currentSrc || v.src || '') : '',"
        "      aSrc: aud ? (aud.currentSrc || aud.src || '') : '',"
        "      iSrc: img ? (img.currentSrc || img.src || '') : '',"
        "      w: primary ? (primary.videoWidth || primary.naturalWidth || 0) : 0,"
        "      h: primary ? (primary.videoHeight || primary.naturalHeight || 0) : 0"
        "    });"
        "  }"
        "}"
        "document.querySelectorAll('[data-testid^=\"hatch-chat-attachment-presentation-\"]').forEach(function(a){ addEl(a, a.getAttribute('data-testid')); });"
        "document.querySelectorAll('div[class*=\"hatch-agent-bubble-bg\"] img, div[class*=\"hatch-agent-bubble-bg\"] video, div[class*=\"hatch-agent-bubble-bg\"] audio, main audio').forEach(function(m){"
        "  var s = m.currentSrc || m.src || '';"
        "  if(s && !s.includes('avatar') && !s.includes('emoji')) addEl(m.parentElement || m, m.tagName === 'AUDIO' ? 'agent-audio' : 'agent-media');"
        "});"
        "return JSON.stringify(list);"
        "})()"
    )

    def attachments(self) -> list[dict]:
        try:
            raw = self.page.js(self._ATT_JS)
            return json.loads(raw) if raw else []
        except Exception:  # noqa: BLE001
            return []

    # ---------------- 发送 ----------------
    # 检查「文字真的进了输入框 + Send 按钮真的被渲染出来」。
    # 两个条件缺一不可：Send 按钮只有 React state 里有文字才会渲染 ——
    # 它在，就说明 React 真的收到了输入（不是 DOM value 被改了而已）。
    _SEND_BUTTON_JS = r"""(function(){
        function visible(e){
            return e.getClientRects().length > 0
                && getComputedStyle(e).visibility !== 'hidden';
        }
        var ta = document.activeElement;
        if (!ta || !ta.matches('textarea') || !visible(ta)) {
            ta = Array.from(document.querySelectorAll('textarea')).find(visible);
        }
        if (!ta) return null;
        var label = /^(?:send(?:\s+message)?|发送(?:消息)?|發送(?:訊息)?|傳送(?:訊息)?|送出)$/i;
        var testId = /^(?:hatch-composer-send-button|composer-send-button|send-button)$/i;
        function isSend(b){
            // The Send button itself uses the bg-chat-user-bubble color class.
            // Exclude message containers, not buttons carrying that color token.
            if (!visible(b) || b.closest('aside,nav,[role="navigation"],'
                + 'div[class*="chat-user-bubble"],div[class*="group/msg"],'
                + 'div[class*="hatch-chat-groupable-bubble"]')) return false;
            return label.test((b.getAttribute('aria-label') || '').trim())
                || testId.test((b.getAttribute('data-testid') || '').trim())
                || label.test((b.innerText || '').trim());
        }
        // Search the nearest composer first. Never search the whole document:
        // a history preview may itself contain "send", "Resend" or "Send feedback".
        for (var r = ta.parentElement; r && r !== document.body; r = r.parentElement) {
            var b = Array.from(r.querySelectorAll('button,[role="button"]')).find(isSend);
            if (b) return b;
            if (r.matches('form,main,[role="main"]')) break;
        }
        return null;
    })()"""
    _SEND_DISABLED_JS = (
        "b.disabled || b.matches(':disabled')"
        " || b.getAttribute('aria-disabled') === 'true' || b.closest('[inert]')"
    )
    _SEND_STATE_JS = (
        "(function(){var ta=document.querySelector('textarea');"
        "var b=" + _SEND_BUTTON_JS + ";"
        "return JSON.stringify({v:ta?ta.value:'',btn:b?("
        + _SEND_DISABLED_JS + "?2:1):0});})()"
    )
    _CLICK_SEND_JS = (
        "(function(){var b=" + _SEND_BUTTON_JS + ";"
        "if(!b)return 'no-button';"
        "if(" + _SEND_DISABLED_JS + ")return 'disabled';"
        "b.click();return 'clicked';})()"
    )

    def _send(self, prompt: str):
        # 1. 确保 textarea 滚动到视口中央并获得真实焦点
        try:
            self.page.js("""(function(){
                var ta = document.querySelector('textarea');
                if (ta) {
                    ta.scrollIntoView({block: 'center', inline: 'nearest'});
                    ta.focus();
                }
            })()""")
        except Exception:
            pass
        time.sleep(0.1)

        rect = self.page.js(
            "(function(){var t=document.querySelector('textarea');if(!t)return null;"
            "var r=t.getBoundingClientRect();"
            "return JSON.stringify({x:Math.round(r.left+r.width/2),"
            "y:Math.round(r.top+r.height/2)});})()")
        if not rect:
            raise MuseGenerationError("找不到聊天输入框")
        c = json.loads(rect)
        for t in ("mousePressed", "mouseReleased"):
            self.page.send("Input.dispatchMouseEvent",
                           {"type": t, "x": c["x"], "y": c["y"],
                            "button": "left", "clickCount": 1})
        time.sleep(0.1)

        # 触发 React 18 原型 setter 以及 input/change 事件以同步发送按钮状态
        # （对于 DeepSeek/Codex 等 100KB+ 超长上下文，直接走原型 setter 仅需 <1s，避免 Input.insertText 逐字注入卡死）
        _SETTER_JS = (
            "(function(t){var ta=document.querySelector('textarea');"
            "if(!ta) return 0;"
            "ta.focus();"
            "var s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;"
            "s.call(ta,t);"
            "ta.dispatchEvent(new Event('input',{bubbles:true}));"
            "ta.dispatchEvent(new Event('change',{bubbles:true}));"
            "return (ta.value||'').length;})(%s)")
        val_len = self.page.js(_SETTER_JS % json.dumps(prompt)) or 0
        if not val_len and len(prompt) < 500:
            self.page.send("Input.insertText", {"text": prompt})
            self.page.js(_SETTER_JS % json.dumps(prompt))

        # 等待发送按钮就绪并点击
        clicked = "no-button"
        t_deadline = time.time() + 3.0
        while time.time() < t_deadline:
            res = self._click_send()
            if res == "clicked":
                clicked = "clicked"
                break
            time.sleep(0.08)

        if clicked != "clicked":
            # 兜底：Ctrl+Enter 或普通 Enter
            for combo in ({"modifiers": 1}, {}):
                for t in ("keyDown", "char", "keyUp"):
                    params = {"type": t, "key": "Enter", "code": "Enter",
                              "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13,
                              "modifiers": combo.get("modifiers", 0)}
                    if t == "char":
                        params["text"] = "\r"
                        params["unmodifiedText"] = "\r"
                    self.page.send("Input.dispatchKeyEvent", params)
                time.sleep(1.0)
                try:
                    if self.page.js("!(document.querySelector('textarea')||{value:''}).value"):
                        clicked = "enter-sent"
                        break
                except Exception:
                    pass
        time.sleep(0.3)
        return clicked

    def _composer_unsent(self) -> str:
        """输入框里还留着什么（没发出去的附件 / 文字）；空串 = 输入框是空的。读不到时按空处理（不误判）。"""
        try:
            n = int(self.page.js(self._ATTACHED_COUNT_JS) or 0)
            t = int(self.page.js("(document.querySelector('textarea')||{value:''}).value.length") or 0)
        except Exception:  # noqa: BLE001
            return ""
        parts = []
        if n:
            parts.append("%d 个附件" % n)
        if t:
            parts.append("%d 字提示词" % t)
        return "、".join(parts)

    def _click_send(self) -> str:
        """只点当前输入框的发送按钮（不重新填字），不把点击等同于上游送达。"""
        try:
            return str(self.page.js(self._CLICK_SEND_JS))
        except Exception:  # noqa: BLE001
            return "error"

    # ---------------- 等待生成 ----------------
    def _last_attachment(self) -> dict | None:
        atts = self.attachments()
        return atts[-1] if atts else None

    def _scroll_bottom(self):
        """滚到聊天底部。muse.ai 的聊天滚动容器是内层 div（不是 document），
        虚拟列表按滚动位置渲染节点 —— 不滚到底，新消息根本不在 DOM 里。"""
        try:
            self.page.js(
                "(function(){"
                "var els=[...document.querySelectorAll('*')].filter(function(e){"
                "var s=getComputedStyle(e);"
                "return (s.overflowY==='auto'||s.overflowY==='scroll')"
                "&&e.scrollHeight>e.clientHeight+100;});"
                "els.sort(function(a,b){return b.scrollHeight-a.scrollHeight;});"
                "if(els[0])els[0].scrollTop=els[0].scrollHeight;"
                "var s=document.scrollingElement||document.body;"
                "s.scrollTop=s.scrollHeight;"
                "var el=document.querySelector('textarea');"
                "if(el)el.scrollIntoView({block:'end'});return 1;})()")
        except Exception:  # noqa: BLE001
            pass

    def _open_turn_video(self, followup: bool) -> dict | None:
        """有些 MP4 气泡仅显示封面，直到打开播放器才挂载视频源。"""
        raw = self.page.js(r"""(function(followup){
            const chat = document.querySelector('#hatch-chat-scroll, [role="log"]');
            if (!chat) return null;
            const user = Array.from(chat.querySelectorAll('div[class*="chat-user-bubble"], [data-testid*="user-message"]')).pop();
            if (followup && !user) return null;
            const cards = Array.from(chat.querySelectorAll('button[aria-label], [role="button"][aria-label], [data-testid="hatch-chat-attachment-presentation-video"]'));
            const card = cards.reverse().find(el => {
                if (el.closest('form, [class*="user-bubble"], [data-testid*="user-message"]')) return false;
                if (user && !(user.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
                return /^(打开|播放|open|play).*\.(mp4|webm|mov)\b/i.test(el.getAttribute('aria-label') || '')
                    || el.matches('[data-testid="hatch-chat-attachment-presentation-video"]');
            });
            if (!card) return null;
            const button = card.closest('button, [role="button"]') || card;
            if (button.disabled || button.getAttribute('aria-disabled') === 'true') return null;
            const before = new Set(document.querySelectorAll('video'));
            button.click();
            return new Promise(resolve => {
                let tries = 0;
                const timer = setInterval(() => {
                    const v = Array.from(document.querySelectorAll('video')).find(el =>
                        (!before.has(el) || button.contains(el)) && (el.currentSrc || el.src)
                        && el.videoWidth && el.videoHeight
                        && (button.contains(el) || el.closest('[aria-label*="视频播放器"], [aria-label*="video player" i]')));
                    if (v) {
                        clearInterval(timer);
                        v.muted = true;
                        v.pause();
                        const src = v.currentSrc || v.src;
                        resolve(JSON.stringify({tid:'video-player', src, vSrc:src, hasVideo:true,
                            afterLastUser:true, w:v.videoWidth, h:v.videoHeight}));
                    } else if (++tries >= 32) {
                        clearInterval(timer);
                        resolve(null);
                    }
                }, 250);
            });
        })(%s)""" % json.dumps(followup), await_promise=True, timeout=12)
        return json.loads(raw) if isinstance(raw, str) else None

    def _wait_attachment(self, baseline_src: str, timeout: int, expect: str,
                         on_progress=None, base_agent_cnt: int = 0,
                         base_att_cnt: int = 0, stop_event=None, baseline_sources=None,
                         allow_text_only: bool = False, is_followup: bool = False,
                         base_agent_txt: str = "") -> dict | None:
        baseline_sources = set(baseline_sources or ()) | {baseline_src}
        deadline = time.time() + timeout
        t_start = time.time()
        stable_src, stable_n = "", 0
        last_txt, txt_stable = "", 0
        refusal_last, refusal_stable = "", 0
        seen_stop = False
        previous_state = None
        last_activity = t_start
        progress_sent = 0
        reported_thread = ""
        next_player_check = 0
        resent = False
        while time.time() < deadline:
            if stop_event is not None and stop_event.is_set():
                raise MuseGenerationError("客户端已断开连接，终止生成任务")
            time.sleep(0.6)
            self._scroll_bottom()
            atts = self.attachments()
            # 严格按期望类型挑选附件，绝不接受跨模态兜底（如将视频请求降级为图片封面）
            matching_atts = []
            for a in atts:
                if is_followup and not a.get("afterLastUser"):
                    continue
                tid = (a.get("tid") or "").lower()
                has_video = bool(a.get("hasVideo"))
                src = a.get("src") or ""
                v_src = a.get("vSrc") or ""
                if expect == "video":
                    # tid 含 "video" 不足以命中：muse 会先把 data-testid 标成
                    # ...-presentation-video，此时 <video> 可能尚未挂上，_ATT_JS 的
                    # primary = v || img 会退回封面 img，src/w/h 全是静帧。
                    # 只认真正的视频源（vSrc / hasVideo / 视频扩展名）。
                    is_match = (
                        has_video
                        or bool(v_src)
                        or src.endswith((".mp4", ".webm", ".mov"))
                    )
                else:
                    is_match = (
                        not bool(a.get("hasAudio"))
                        and not src.endswith((".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus"))
                        and (("image" in tid) or (not has_video and not src.endswith((".mp4", ".webm", ".mov"))))
                    )
                if is_match:
                    matching_atts.append(a)

            att = matching_atts[-1] if matching_atts else None
            if att:
                src = att.get("src") or ""
                v_src = att.get("vSrc") or ""
                w = att.get("w", 0) or 0
                h = att.get("h", 0) or 0
                # 视频任务禁止用封面 src 冒充成品；无 vSrc 时仅接受显式视频后缀的 src
                if expect == "video":
                    check_src = v_src if v_src else (
                        src if src.endswith((".mp4", ".webm", ".mov")) else ""
                    )
                else:
                    check_src = src
                if check_src and check_src not in baseline_sources:
                    ready = (w > 0 and h > 0)
                    if not ready:
                        if check_src == stable_src:
                            stable_n += 1
                        else:
                            stable_src, stable_n = check_src, 0
                        ready = stable_n >= 1
                    if ready:
                        # 媒体卡片刚挂上时 Muse 往往仍在继续输出自检/追问气泡，最多宽限 10s 等 Stop 结束以拿全多段回复
                        t_settle = min(deadline, time.time() + 10.0)
                        while time.time() < t_settle:
                            try:
                                still_running = self.page.js("""!!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
                                    || document.querySelector('button[aria-label*="Stop" i]')
                                    || document.querySelector('button[aria-label*="停止"]'))""")
                            except Exception:
                                still_running = False
                            if not still_running:
                                time.sleep(0.4)
                                break
                            time.sleep(0.5)
                        return att
            elapsed = time.time() - t_start
            cur_cnt = base_agent_cnt
            cur_txt = ""
            has_stop = False
            tail = ""
            try:
                st_raw = self.page.js("""(function(){
                    var bs=[].slice.call(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
                        .filter(function(b){return /hatch-agent-bubble-bg/.test(b.className||'');});
                    var lastBubble = bs.length ? bs[bs.length-1] : null;
                    var lastTxt = lastBubble ? (lastBubble.innerText||'').trim() : '';
                    var domOpts = lastBubble ? [].slice.call(lastBubble.querySelectorAll('button'))
                        .map(function(btn){return (btn.innerText||'').trim();})
                        .filter(function(t){return t.length>=2 && t.length<=80 && !/^(copy|复制|重试|retry|like|dislike|share|下载|download)$/i.test(t);})
                        : [];
                    var hasStop = !!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
                        || document.querySelector('button[aria-label*="Stop" i]')
                        || document.querySelector('button[aria-label*="停止"]'));
                    var tail = document.body ? (document.body.innerText||'').slice(-1200) : '';
                    return JSON.stringify({cnt: bs.length, txt: lastTxt, opts: domOpts, stop: hasStop, tail: tail,
                        path: location.pathname || '', href: location.href || ''});
                })()""")
                st = json.loads(st_raw) if st_raw else {}
            except Exception:
                st = {}
            tail = st.get("tail") or ""
            cur_cnt = int(st.get("cnt") or 0)
            cur_txt = st.get("txt") or ""
            dom_opts = [str(x).strip() for x in (st.get("opts") or []) if str(x).strip()]
            has_stop = bool(st.get("stop"))
            path = st.get("path") or ""
            seen_stop = seen_stop or has_stop
            state = (cur_cnt, cur_txt, len(atts), has_stop, path)
            if previous_state is None or state != previous_state:
                last_activity = time.time()
                previous_state = state

            is_new_agent_reply = (cur_cnt > base_agent_cnt or (is_followup and bool(cur_txt) and cur_txt != base_agent_txt)) and (not is_followup or cur_txt != base_agent_txt)
            has_pending_card_now = expect == "video" and any(
                (not is_followup or a.get("afterLastUser"))
                and ("video" in (a.get("tid") or "").lower())
                and ((a.get("vSrc") or a.get("src") or "") not in baseline_sources)
                for a in atts
            )
            if on_progress:
                milestone = 20
                stage_msg = "已提交指令，等待 Muse 响应..."
                if seen_stop:
                    milestone = 30
                    stage_msg = "Muse 正在处理视频请求…" if expect == "video" else "Muse 正在绘制图片..."
                if is_new_agent_reply or has_pending_card_now:
                    milestone = 45
                    stage_msg = "Muse 已回复，等待视频附件…" if expect == "video" else "Muse 正在输出高清图像..."
                # 新对话地址可能在两次进度变化之间才出现，不能等到视频完成才上报。
                href = (st.get("href") or "").split("?", 1)[0].split("#", 1)[0].rstrip("/")
                if (expect == "video" and href != reported_thread
                        and re.fullmatch(r"https://muse\.ai/thread/(?!new$)[\w-]+", href)):
                    reported_thread = href
                    self._emit_progress(on_progress, max(progress_sent, milestone), stage_msg, href)
                    progress_sent = max(progress_sent, milestone)
                elif milestone > progress_sent:
                    self._emit_progress(on_progress, milestone, stage_msg)
                    progress_sent = milestone

            if expect == "video" and (is_new_agent_reply or has_pending_card_now) and not has_stop and elapsed >= next_player_check:
                next_player_check = elapsed + 12
                player = self._open_turn_video(is_followup)
                if player and player["vSrc"] not in baseline_sources:
                    return player

            # 发出 12 秒后若输入框里还留着文字 / 附件 = 这条消息没发出去，补点一次发送；45 秒仍没发出就报错。
            if elapsed > (12.0 if is_followup else 25.0) and not is_new_agent_reply:
                unsent = self._composer_unsent()
                if unsent and not resent:
                    resent = True
                    log.warning("提示词发出 %.0f 秒后仍在输入框（%s），补点一次发送", elapsed, unsent)
                    self._click_send()
                elif unsent and elapsed > (45.0 if is_followup else 60.0):
                    raise MuseGenerationError("提示词没有发出去（%s 仍在输入框里），终止等待并重试" % unsent)

            if re.search(r"额度不足|积分不足|out of credits|达到上限|token limit", tail, re.I):
                raise MuseGenerationError("账号额度不足")
            # A Stop button is also shown for messages never acknowledged by the gateway.
            if elapsed > 30.0 and cur_cnt == base_agent_cnt and re.search(
                    r"Still sending|Delivery not confirmed|正在发送|未确认送达", tail, re.I):
                raise MuseGenerationError(
                    "提示词未成功送达后端（Still sending / Delivery not confirmed），终止等待并重试")

            refusal_source = cur_txt if cur_cnt > base_agent_cnt else (
                tail if seen_stop and not has_stop and elapsed > 20.0 else "")
            refusal = self._media_refusal_text(refusal_source, expect)
            if refusal and not has_stop and len(atts) <= base_att_cnt:
                if refusal == refusal_last:
                    refusal_stable += 1
                else:
                    refusal_last, refusal_stable = refusal, 0
                if refusal_stable >= 4 and elapsed > 8.0:
                    if expect == "video" and not dom_opts and not self._is_muse_question_or_options(refusal):
                        raise MuseModelRefusalError(f"Muse 拒绝生成：{refusal}")
                    meta = self._capture_thread_meta()
                    if meta.get("thread_url"):
                        full_reply = meta.get("reply_text") or refusal
                        raise MuseNeedInputError(
                            f"Muse 拒绝生成：{refusal}",
                            thread_url=meta["thread_url"],
                            reply_text=full_reply,
                            options=self._extract_muse_options(full_reply),
                        )
                    raise MuseModelRefusalError(f"Muse 拒绝生成：{refusal}")
            else:
                refusal_last, refusal_stable = "", 0

            has_new_att = (len(matching_atts) > 0) if is_followup else (len(atts) > base_att_cnt)
            if is_new_agent_reply and cur_txt and not has_stop and not has_new_att and not has_pending_card_now:
                # 视频回执可能比附件早几分钟。文字稳定本身不能说明需要用户确认。
                is_question = bool(dom_opts) or self._is_muse_question_or_options(cur_txt)
                if expect == "video" and not allow_text_only:
                    wait_for_media = not is_question or (not dom_opts and self._media_status_pending(cur_txt))
                else:
                    wait_for_media = self._media_status_pending(cur_txt)
                if not wait_for_media:
                    if cur_txt == last_txt:
                        txt_stable += 1
                    else:
                        last_txt, txt_stable = cur_txt, 0
                    stable_limit = 5 if dom_opts else (8 if (allow_text_only or is_question) else 45)
                    min_elapsed = 4.0 if dom_opts else (6.0 if (allow_text_only or is_question) else 20.0)
                    if txt_stable >= stable_limit and elapsed > min_elapsed:
                        merged_opts = dom_opts or self._extract_muse_options(cur_txt)
                        if allow_text_only:
                            return {"_text_only": True, "reply_text": cur_txt, "options": merged_opts}
                        meta = self._capture_thread_meta()
                        full_reply = meta.get("reply_text") or cur_txt
                        final_opts = meta.get("options") or merged_opts or self._extract_muse_options(full_reply)
                        if meta.get("thread_url"):
                            raise MuseNeedInputError(
                                full_reply,
                                thread_url=meta["thread_url"],
                                reply_text=full_reply,
                                options=final_opts,
                            )
                        clean = self._clean_model_text(cur_txt)
                        raise MuseGenerationError(
                            f"模型仅返回文本且长时间未出现媒体: {clean}")
                else:
                    txt_stable = 0
            else:
                txt_stable = 0

            # Muse accepted the click but never created a thread. Requiring a completed
            # Stop-button lifecycle, an idle page, no messages/attachments and /thread/new
            # avoids treating ordinary long video rendering as failure.
            if (expect == "video" and seen_stop and not has_stop
                    and path.rstrip("/").endswith("/thread/new")
                    and cur_cnt <= base_agent_cnt and len(atts) <= base_att_cnt
                    and elapsed >= 180.0 and time.time() - last_activity >= 90.0):
                raise MuseGenerationError(
                    "Muse 未建立视频任务线程，页面在提交结束后持续无响应（已提前停止等待）")
        return None

    @staticmethod
    def _emit_progress(on_progress, pct: int, stage_text: str = "", thread_url: str = "") -> None:
        if not on_progress:
            return
        if thread_url:
            try:
                on_progress(pct, stage_text, thread_url=thread_url)
                return
            except TypeError:
                pass
            except Exception:
                return
        try:
            on_progress(pct, stage_text)
        except TypeError:
            try:
                on_progress(pct)
            except Exception:
                pass
        except Exception:
            pass

    @staticmethod
    def _clean_model_text(text: str, limit: int = 240) -> str:
        clean = re.sub(r"\s+", " ", text or "").strip()
        return clean[:limit]

    @staticmethod
    def _is_muse_question_or_options(text: str) -> bool:
        if not text:
            return False
        return bool(re.search(
            r"你确认后|确认吗|是否确认|是否继续|请确认|请选择|请先确认|选哪|方案\s*[12A-D]|选项\s*[12A-D]|"
            r"还是重做|还是直接|还是用|你希望|需要我|没有产出视频文件|没有产出图片|无需重发提示词|"
            r"我可以先|要我直接|请告诉我|"
            r"\b(?:confirm|choose|select\s+an?\s+option|which\s+option|would\s+you\s+like|please\s+let\s+me\s+know)\b",
            text, re.I,
        ))

    @staticmethod
    def _extract_muse_options(text: str) -> list[str]:
        """从 Muse 的回复里提取编号选项或确认项，方便用户在画布里直接点选。"""
        if not text:
            return []
        opts: list[str] = []
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            m = re.match(r"^(?:[1-9][.、)）]|[A-D][.、)）]|(?:方案|选项)\s*[1-9A-D][：:\s-])\s*(.+)$", line, re.I)
            if m:
                item = re.sub(r"\s+", " ", m.group(0)).strip()
                if 2 <= len(item) <= 120 and item not in opts:
                    opts.append(item)
        if not opts and re.search(r"你确认后|确认吗|是否确认|请确认|无需重发提示词|是否继续|confirm", text, re.I):
            opts = ["确认，按这个规格直接生成", "取消，我来补充修改要求"]
        return opts[:6]

    @staticmethod
    def _media_status_pending(text: str) -> bool:
        """A success claim can precede an attachment; it is never delivery proof."""
        if re.search(
                r"(?:未|没(?:有)?|无法|不能|未能)[^。！？!?\n]{0,16}(?:生成|制作|提供|完成)|"
                r"(?:生成|制作|渲染|处理)[^。！？!?\n]{0,12}(?:失败|未成功)|"
                r"\b(?:not|never|hasn['’]t|wasn['’]t|isn['’]t)\s+(?:(?:be|been|successfully)\s+){0,3}"
                r"(?:generated|created|completed|ready)|"
                r"\b(?:no|without)\s+(?:video|clip|image|picture|animation)\b"
                r"[^.\n]{0,60}\b(?:generated|created|ready)|"
                r"\b(?:failed|cannot|can['’]t|could not|couldn['’]t|unable to)\b"
                r"[^.\n]{0,60}\b(?:generat(?:e|ed|ing)|creat(?:e|ed|ing)|render|provide|video|image)\b|"
                r"\b(?:video|image|render|upload)\b[^.\n]{0,32}\bfailed\b",
                text, re.I):
            return False
        return bool(re.search(
            r"\.(?:webp|png|jpe?g|mp4|webm)|imagine_media|deliverable|"
            r"generated\s+.*image|verified\s+generated|artifact|"
            r"^(?:已(?:经)?(?:成功)?生成|生成好了|生成完毕|已完成|做好了)(?:[，。！\s]|$)|"
            r"抽查的几帧|这个版本接受|还是重做|这一版|正在渲染|正在生成|开始生成|请稍等|请稍候|"
            r"(?:视频|影片|短片|图片|图像)[^。！？!?\n]{0,40}"
            r"(?:已(?:经)?(?:成功)?生成|生成(?:成功|好了|完毕|完成)|已(?:经)?完成|做好了)|"
            r"(?:已(?:经)?(?:成功)?生成|生成好了|生成完毕|已完成|做好了)"
            r"[^。！？!?\n]{0,32}(?:视频|影片|短片|图片|图像)|"
            r"\b(?:video|clip|image|picture|animation)\b[^.\n]{0,60}"
            r"\b(?:generated|created|rendered|completed|ready)\b|"
            r"\b(?:generated|created|rendered|completed)\b[^.\n]{0,32}"
            r"\b(?:video|clip|image|picture|animation)\b", text, re.I))

    @classmethod
    def _media_refusal_text(cls, text: str, expect: str) -> str:
        """Return an explicit media/prompt refusal from Muse so the exact reason reaches the user."""
        if not text:
            return ""
        region_patterns = [
            r"^(?:本次)?视频(?:生成|渲染|合成)(?:失败|未成功)(?:[，。！：,:!\s]|$)",
            r"^(?:the\s+)?video\s+(?:generation|rendering)\s+failed\b",
            r"^(?:没生成成|视频没生成成功|视频未生成成功|视频生成失败)[^\n]{0,240}"
            r"(?:国家|地区|country|region)[^\n]{0,160}(?:不支持|不可用|无法|not available|unavailable|not supported)",
            r"^(?:could not|couldn't|cannot|can't|unable to)[^\n]{0,120}video[^\n]{0,160}"
            r"(?:country|region|not available|unavailable|not supported)",
        ] if expect == "video" else [
            r"^(?:图片没生成成功|图片未生成成功|图片生成失败|无法生成图片)",
            r"^(?:could not|couldn't|cannot|can't|unable to)[^\n]{0,120}image",
        ]
        prompt_refusal_pattern = re.compile(
            r"(?:换个提示词|更换提示词|修改提示词|调整提示词|换一个提示词|换一种描述|请换[^\n]{0,12}(?:提示词|描述)|请修改[^\n]{0,12}(?:提示词|描述)|"
            r"(?:抱歉|对不起|很抱歉)[^\n]{0,40}(?:无法|不能|未能)[^\n]{0,20}(?:生成|制作|创建|提供)|"
            r"(?:无法|不能|拒绝|不适合)[^\n]{0,16}(?:为您)?(?:生成|制作|创建)[^\n]{0,20}(?:视频|图片|图像|内容)|"
            r"(?:违反|不符合|触发)[^\n]{0,20}(?:安全|内容|使用|社区)?(?:政策|规范|准则|限制|审核)|"
            r"content\s*policy|safety\s*(?:policy|guidelines)|inappropriate|try\s+a\s+different\s+prompt|modify\s+your\s+prompt|"
            r"(?:cannot|can['’]t|unable\s+to|could\s+not|couldn['’]t)\s+(?:generat(?:e|ing)|creat(?:e|ing)|make)\s+(?:this|the|a)?\s*(?:video|image|content))",
            re.I,
        )
        lines = [cls._clean_model_text(line, limit=500) for line in (text or "").splitlines()]
        lines = [line for line in lines if line]
        for line in reversed(lines):
            if any(re.search(pattern, line, re.I) for pattern in region_patterns):
                return line
        if any(prompt_refusal_pattern.search(line) for line in lines):
            joined = " ".join(lines[-4:])
            return cls._clean_model_text(joined, limit=400)
        return ""

    # ---------------- 取字节 ----------------
    _EXTRACT_JS = r"""
    (async function(src, expect){
      try{
        var u = src;
        if(!u) return JSON.stringify({ok:false,err:'no-media-src'});
        if(expect === 'video'){
          for(const v of document.querySelectorAll('video')){
            if((v.currentSrc || v.src) === u){ v.muted = true; v.pause(); }
          }
        }
        var r = await fetch(u);
        if(!r.ok) return JSON.stringify({ok:false,err:'media-http-'+r.status});
        var b = await r.blob();
        var ab = await b.arrayBuffer();
        var bytes = new Uint8Array(ab);
        var s = '';
        for(var i=0; i<bytes.length; i+=65536){
          s += String.fromCharCode.apply(null, bytes.subarray(i, i+65536));
        }
        return JSON.stringify({ok:true, mime:b.type||'', size:b.size, url:u, b64:btoa(s)});
      }catch(e){
        return JSON.stringify({ok:false, err:String(e)});
      }
    })(%s, %s)
    """

    # ---------------- 文本 / 代码对话 ----------------
    _AGENT_TEXT_JS = (
        "(function(){"
        "var bs=[].slice.call(document.querySelectorAll("
        "'div[class*=\"hatch-chat-groupable-bubble\"]'));"
        "for(var i=bs.length-1;i>=0;i--){"
        "var cs=bs[i].className||'';"
        "if(/hatch-agent-bubble-bg/.test(cs))return bs[i].innerText||'';}"
        "return '';})()"
    )
    _USER_COUNT_JS = (
        "(function(){"
        "var bs=[].slice.call(document.querySelectorAll("
        "'div[class*=\"hatch-chat-groupable-bubble\"]'));"
        "var n=0;for(var i=0;i<bs.length;i++){"
        "if(/chat-user-bubble/.test(bs[i].className||''))n++;}"
        "return String(n);})()"
    )
    _AGENT_COUNT_JS = (
        "(function(){"
        "var bs=[].slice.call(document.querySelectorAll("
        "'div[class*=\"hatch-chat-groupable-bubble\"]'));"
        "var n=0;for(var i=0;i<bs.length;i++){"
        "if(/hatch-agent-bubble-bg/.test(bs[i].className||''))n++;}"
        "return String(n);})()"
    )
    _POLL_CHAT_JS = (
        "(function(){"
        "var els=[...document.querySelectorAll('*')].filter(function(e){"
        "var s=getComputedStyle(e);"
        "return (s.overflowY==='auto'||s.overflowY==='scroll')&&e.scrollHeight>e.clientHeight+100;});"
        "els.sort(function(a,b){return b.scrollHeight-a.scrollHeight;});"
        "if(els[0])els[0].scrollTop=els[0].scrollHeight;"
        "var scope=document.querySelector('main,[class*=\"chat-scroll\"],[class*=\"hatch-chat-scroll\"]')||document.body;"
        "var bs=[].slice.call(scope.querySelectorAll('div[class*=\"hatch-chat-groupable-bubble\"]'))"
        ".filter(function(b){return /hatch-agent-bubble-bg/.test(b.className||'');});"
        "var nonEmpty=bs.filter(function(b){return ((b.innerText||'').trim().length)>0;});"
        "var txt=nonEmpty.length?(nonEmpty[nonEmpty.length-1].innerText||'').trim():'';"
        "var stop=!!(document.querySelector('[data-testid=\"hatch-composer-stop-button\"]')"
        "||document.querySelector('button[aria-label*=\"Stop\" i]')"
        "||document.querySelector('button[aria-label*=\"停止\"]'));"
        "return JSON.stringify({cnt:nonEmpty.length,total:bs.length,txt:txt,stop:stop});})()"
    )

    def _agent_text(self) -> str:
        """最后一个助手气泡的文本（取不到就返回空串）。"""
        try:
            return (self.page.js(self._AGENT_TEXT_JS) or "").strip()
        except Exception:  # noqa: BLE001
            return ""

    def _agent_count(self) -> int:
        try:
            return int(self.page.js(self._AGENT_COUNT_JS) or 0)
        except Exception:  # noqa: BLE001
            return 0

    def _user_count(self) -> int:
        try:
            return int(self.page.js(self._USER_COUNT_JS) or 0)
        except Exception:  # noqa: BLE001
            return 0

    def _poll_chat(self) -> tuple[int, str, bool]:
        try:
            raw = self.page.js(self._POLL_CHAT_JS)
            if raw:
                d = json.loads(raw)
                return int(d.get("cnt") or 0), (d.get("txt") or "").strip(), bool(d.get("stop"))
        except Exception:
            pass
        return 0, "", False

    def chat_stream(self, cookies: dict, prompt: str, expires: dict | None = None,
                    timeout: int | None = None, account_id: str | None = None,
                    stop_event=None, reference_images: list[str] | None = None):
        """发一条消息（可选附带参考图片），流式 yield 增量文本。"""
        timeout = int(timeout or getattr(self.cfg, "chat_timeout", 300))
        refs = [r for r in (reference_images or []) if r]
        self.ensure_page(cookies, expires, account_id=account_id)
        # 带图片分析时强制开干净新会话，避免历史对话或残留附件污染看图结果
        self.reset_thread(for_chat=not refs)
        upload = self._attach_images(refs) if refs else None
        if not refs:
            self._clear_attachments()
        try:
            base_agent, base_text, _ = self._poll_chat()
            send_res = self._send(prompt)
            if send_res not in ("clicked", "enter-sent"):
                raise MuseGenerationError(f"提示词发送未确认（{send_res}），请重试")

            t_sent = time.time()
            deadline = t_sent + timeout
            first_token_deadline = min(deadline, t_sent + (90.0 if refs else 55.0))
            still_sending_after = 24.0 if refs else 14.0
            sent, last, stable = "", None, 0
            last_cnt = base_agent
            last_change_at = t_sent
            got_first = False

            # 1. 等待助手生成并开始吐字（高频 60ms 采样，捕获到首批增量文字瞬间 yield 出去）
            while time.time() < first_token_deadline:
                if stop_event is not None and stop_event.is_set():
                    return
                time.sleep(0.06)
                cnt, cur, has_stop = self._poll_chat()
                if not cur or (cnt <= base_agent and cur == base_text):
                    if time.time() - t_sent > still_sending_after:
                        try:
                            tail = self.page.js("document.body.innerText.slice(-500)") or ""
                        except Exception:
                            tail = ""
                        if "Still sending" in tail or "Connecting..." in tail:
                            raise MuseGenerationError("云端 VM 连接超时 (Still sending)")
                    continue

                delta = _incremental_delta(sent, cur)
                if delta:
                    sent = cur
                    yield delta
                    last = cur
                    last_cnt = cnt
                    last_change_at = time.time()
                    got_first = True
                    break

            if not got_first:
                raise MuseGenerationError("等待助手首字响应超时")

            # 2. 持续捕获增量文本（支持 Muse 多气泡输出与 Markdown/代码块重排防重复）
            while time.time() < deadline:
                if stop_event is not None and stop_event.is_set():
                    return
                time.sleep(0.06)
                cnt, cur, has_stop = self._poll_chat()
                if not cur:
                    continue

                if cnt > last_cnt:
                    # 同一轮回复产生新的助手气泡（常见于看图思考后再输出最终 JSON）
                    delta = ("\n" + cur) if sent else cur
                    sent = cur
                    last = cur
                    last_cnt = cnt
                    stable = 0
                    last_change_at = time.time()
                    yield delta
                elif cur != last:
                    delta = _incremental_delta(sent, cur)
                    if (
                        not delta
                        and len(sent) < 120
                        and not any(ch in sent for ch in "{[")
                        and cur.lstrip().startswith(("{", "[", "```"))
                    ):
                        # 气泡从短暂思考提示词替换为正式 JSON，整段补发防漏词
                        delta = "\n" + cur
                    if delta:
                        sent = cur
                        yield delta
                    last = cur
                    stable = 0
                    last_change_at = time.time()
                else:
                    stable += 1
                    idle_sec = time.time() - last_change_at
                    # Stop 按钮消失说明前端生成彻底结束，连续 ~0.36s 无新文本即正常退出
                    if not has_stop and stable >= 6:
                        return
                    # Stop 按钮仍在说明模型仍在看图/思考/流式吐字，最长宽限 45s 防止中途截断 JSON
                    if has_stop and idle_sec >= 45.0:
                        return

            raise MuseGenerationError("等待助手回复超时")
        finally:
            if upload:
                shutil.rmtree(upload["dir"], ignore_errors=True)

    def chat(self, cookies: dict, prompt: str, expires: dict | None = None,
             timeout: int | None = None, account_id: str | None = None,
             reference_images: list[str] | None = None) -> str:
        """发一条消息，返回完整回复文本（非流式）。"""
        out = ""
        for chunk in self.chat_stream(
            cookies, prompt, expires, timeout,
            account_id=account_id, reference_images=reference_images,
        ):
            out += chunk
        return out

    def extract_bytes(self, src: str, expect: str = "image", retries: int = 4):
        last = "未知"
        js_timeout = 900 if expect == "video" else 600
        for _ in range(retries):
            raw = self.page.js(self._EXTRACT_JS % (json.dumps(src), json.dumps(expect)),
                               await_promise=True, timeout=js_timeout)
            try:
                info = json.loads(raw) if isinstance(raw, str) else raw
            except Exception:  # noqa: BLE001
                info = {"ok": False, "err": f"解析失败 {str(raw)[:150]}"}
            if info.get("ok"):
                return base64.b64decode(info["b64"]), info.get("mime", ""), info.get("url", "")
            last = info.get("err", "未知")
            time.sleep(2)
        raise MuseGenerationError(f"未能取回生成结果: {last}")

    # ---------------- 灯箱原图兜底 ----------------
    def _try_lightbox_fullres(self, inline_src: str, inline_size: int, upload_hashes: set[str]) -> dict | None:
        """点击聊天气泡内联缩略图打开灯箱，尝试提取大图或点击右上角下载按钮获取高清原图。"""
        opened = False
        try:
            res = self.page.js("""(function(src){
                var imgs = [...document.querySelectorAll('img')];
                var target = imgs.find(function(m){ return (m.currentSrc || m.src || '') === src; });
                if(!target) return 'no-img';
                var clickEl = target.closest('button, a, [role="button"], [data-testid^="hatch-chat-attachment-presentation-"]') || target;
                clickEl.click();
                return 'clicked';
            })(%s)""" % json.dumps(inline_src))
            if res != "clicked":
                return None
            opened = True
            # 等待灯箱渲染并加载大图
            best_src = None
            best_w = 0
            best_h = 0
            for _ in range(12):
                time.sleep(0.35)
                info_raw = self.page.js("""(function(inlineSrc){
                    var imgs = [...document.querySelectorAll('img')];
                    var best = null;
                    for (var i = 0; i < imgs.length; i++) {
                        var m = imgs[i];
                        var r = m.getBoundingClientRect();
                        if (r.width < 250 || r.height < 150) continue;
                        var nw = m.naturalWidth || 0;
                        var nh = m.naturalHeight || 0;
                        var s = m.currentSrc || m.src || '';
                        if (!s || s.includes('avatar')) continue;
                        if (!best || nw > best.nw || (s !== inlineSrc && r.width > best.rw)) {
                            best = { src: s, nw: nw, nh: nh, rw: r.width };
                        }
                    }
                    return JSON.stringify(best || {});
                })(%s)""" % json.dumps(inline_src))
                info = json.loads(info_raw) if isinstance(info_raw, str) and info_raw else {}
                if info.get("src") and (info.get("nw", 0) >= 800 or info.get("src") != inline_src):
                    best_src = info["src"]
                    best_w = int(info.get("nw") or 0)
                    best_h = int(info.get("nh") or 0)
                    break

            if best_src:
                try:
                    hi_data, hi_mime, hi_url = self.extract_bytes(best_src, expect="image", retries=2)
                    if hi_data and len(hi_data) > inline_size and hashlib.sha256(hi_data).hexdigest() not in upload_hashes:
                        ext = self._pick_ext(hi_mime, hi_url, "image")
                        name = f"{uuid.uuid4().hex}{ext}"
                        dst = os.path.join(self.cfg.media_dir, name)
                        with open(dst, "wb") as f:
                            f.write(hi_data)
                        return {"path": dst, "filename": name, "size": len(hi_data), "ext": ext, "mime": hi_mime,
                                "kind": "image", "via": "lightbox-blob", "w": best_w, "h": best_h}
                except Exception:  # noqa: BLE001
                    pass

            # 若灯箱内未直接拿到更大图片字节，尝试点击灯箱右上角下载按钮
            directory = self.download_dir
            before = set(os.listdir(directory))
            dl_clicked = self.page.js("""(function(){
                var btns = [...document.querySelectorAll('a[download], button, [role="button"]')];
                var explicit = btns.find(function(x){
                    var al = (x.getAttribute('aria-label') || x.getAttribute('title') || x.innerText || '');
                    return /下载|保存|download/i.test(al);
                });
                if (explicit) { explicit.click(); return 'explicit'; }
                // 灯箱右上角通常是一组圆形按钮（最右侧为下载图标）
                var topRight = btns.filter(function(x){
                    var r = x.getBoundingClientRect();
                    return r.width > 20 && r.width < 80 && r.top >= 0 && r.top < 120 && r.right > window.innerWidth * 0.75;
                }).sort(function(a, b){ return b.getBoundingClientRect().right - a.getBoundingClientRect().right; });
                if (topRight.length) { topRight[0].click(); return 'topright'; }
                return 'none';
            })()""")
            if dl_clicked != "none":
                deadline = time.time() + 20
                while time.time() < deadline:
                    time.sleep(0.5)
                    new = [f for f in (set(os.listdir(directory)) - before) if not f.endswith(".crdownload")]
                    if new:
                        p = os.path.join(directory, max(new, key=lambda f: os.path.getmtime(os.path.join(directory, f))))
                        if os.path.getsize(p) > inline_size:
                            with open(p, "rb") as f:
                                dl_bytes = f.read()
                            if hashlib.sha256(dl_bytes).hexdigest() not in upload_hashes:
                                ext = os.path.splitext(p)[1].lower() or ".png"
                                name = f"{uuid.uuid4().hex}{ext}"
                                dst = os.path.join(self.cfg.media_dir, name)
                                shutil.move(p, dst)
                                return {"path": dst, "filename": name, "size": len(dl_bytes), "ext": ext,
                                        "mime": mimetypes.guess_type(dst)[0] or "image/png",
                                        "kind": "image", "via": "lightbox-download", "w": best_w, "h": best_h}
                        if os.path.exists(p):
                            os.remove(p)
                        break
        except Exception:  # noqa: BLE001
            pass
        finally:
            if opened:
                try:
                    self.page.js("""(function(){
                        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
                        var closeBtn = [...document.querySelectorAll('button, [role="button"]')].find(function(x){
                            var r = x.getBoundingClientRect();
                            var al = (x.getAttribute('aria-label') || '');
                            return (/close|关闭/i.test(al)) || (r.left >= 0 && r.left < 90 && r.top >= 0 && r.top < 100 && r.width > 20 && r.width < 80);
                        });
                        if (closeBtn) closeBtn.click();
                    })()""")
                except Exception:  # noqa: BLE001
                    pass
        return None

    # ---------------- 下载兜底 ----------------
    def _download_fallback(self, src: str, timeout: int = 600) -> str | None:
        directory = self.download_dir
        before = set(os.listdir(directory))
        # ponytail: fail closed when the selected result has no local download;
        # never click an unrelated/global button that can return the upload.
        clicked = self.page.js("""(function(src){
            var media=[...document.querySelectorAll('img,video')]
                .find(m=>(m.currentSrc||m.src||'')===src);
            var node=media && media.closest('[data-testid^="hatch-chat-attachment-presentation-"]');
            if(!node) return 'none';
            node=node.closest('[class*="group/widget-presentation"]')||node;
            var b=[...node.querySelectorAll('button,[role=button]')]
                .find(x=>/下载|保存|download/i.test(x.getAttribute('aria-label')||''));
            if(!b) return 'none';
            b.click();return 'ok';
        })(%s)""" % json.dumps(src))
        if clicked == "none":
            return None
        deadline = time.time() + timeout
        while time.time() < deadline:
            time.sleep(1.5)
            new = [f for f in (set(os.listdir(directory)) - before)
                   if not f.endswith(".crdownload")]
            if new:
                p = os.path.join(directory, max(
                    new, key=lambda f: os.path.getmtime(os.path.join(directory, f))))
                if os.path.getsize(p) > 0:
                    return p
        return None

    def _normalize_image(self, img: str) -> tuple[str, str]:
        """Normalize one reference file (image/video/audio/document) and enforce
        source, MIME, size and video-duration policy."""
        if not img:
            return "", "image/png"
        img = str(img).strip()

        def checked(data: bytes, mime: str, fallback: str = "image/png",
                    name: str = "") -> tuple[str, str]:
            mime = (mime or "").split(";", 1)[0].strip().lower()
            mime = _MIME_ALIASES.get(mime, mime)
            if mime in _GENERIC_MIMES:
                mime = (_sniff_mime(data)
                        or _MIME_ALIASES.get(mimetypes.guess_type(name)[0] or "",
                                             mimetypes.guess_type(name)[0] or "")
                        or "")
            if mime not in REFERENCE_MIME_EXT:
                raise MuseGenerationError(
                    f"参考文件类型不受支持（{mime or 'unknown'}）；"
                    "支持图片、视频(mp4/mov/webm/3gp)、音频(mp3/wav/m4a/ogg/flac/aac/opus)与 PDF/Word")
            if len(data) > MAX_REFERENCE_IMAGE_BYTES:
                raise MuseGenerationError(
                    f"单个参考素材超过 {MAX_REFERENCE_IMAGE_BYTES // _MIB} MiB 限制")
            if mime.startswith("video/"):
                seconds = _webm_duration(data) if mime == "video/webm" else _mp4_duration(data)
                if seconds is None or not math.isfinite(seconds) or seconds <= 0:
                    raise MuseGenerationError("无法确认参考视频时长，请提供带有效时长信息的 MP4/MOV/WebM/3GP 文件")
                if seconds > MAX_REFERENCE_VIDEO_SECONDS:
                    raise MuseGenerationError(
                        f"参考视频时长 {seconds:.0f} 秒，超过 {MAX_REFERENCE_VIDEO_SECONDS} 秒限制")
            return base64.b64encode(data).decode("ascii"), mime

        if img.startswith("data:"):
            head, sep, payload = img.partition(",")
            if not sep:
                raise MuseGenerationError("参考图 Data URL 格式无效")
            mime = head[5:].split(";", 1)[0]
            try:
                data = (base64.b64decode(payload.strip(), validate=True)
                        if ";base64" in head.lower()
                        else urllib.parse.unquote_to_bytes(payload))
            except (binascii.Error, ValueError) as exc:
                raise MuseGenerationError("参考图 Data URL 编码无效") from exc
            return checked(data, mime)

        local_media_name = ""
        if img.startswith("/v1/media/"):
            local_media_name = img[len("/v1/media/"):].split("?", 1)[0].strip()
        elif img.startswith(("http://", "https://")):
            parsed = urllib.parse.urlsplit(img)
            host = (parsed.hostname or "").lower()
            if host in ("127.0.0.1", "localhost", "::1") and parsed.path.startswith("/v1/media/"):
                local_media_name = parsed.path[len("/v1/media/"):].strip()
        if local_media_name and "/" not in local_media_name and "\\" not in local_media_name and ".." not in local_media_name:
            local_path = os.path.join(self.cfg.media_dir, local_media_name)
            if os.path.isfile(local_path):
                if os.path.getsize(local_path) > MAX_REFERENCE_IMAGE_BYTES:
                    raise MuseGenerationError(
                        f"单个参考素材超过 {MAX_REFERENCE_IMAGE_BYTES // _MIB} MiB 限制")
                with open(local_path, "rb") as f:
                    return checked(f.read(MAX_REFERENCE_IMAGE_BYTES + 1),
                                   mimetypes.guess_type(local_path)[0] or "", name=local_path)

        if img.startswith(("http://", "https://")):
            try:
                req = urllib.request.Request(img, headers={"User-Agent": "Mozilla/5.0"})
                response = (urllib.request.urlopen(req, timeout=20)
                            if self.cfg.ref_image_private_fetch
                            else _open_public_ref_image(img))
                with response as resp:
                    declared = resp.headers.get("Content-Type")
                    mime = resp.headers.get_content_type() if declared else ""
                    data = resp.read(MAX_REFERENCE_IMAGE_BYTES + 1)
                return checked(data, mime, name=urllib.parse.urlsplit(img).path)
            except (RefImageSafetyError, MuseGenerationError):
                raise
            except Exception as exc:
                raise MuseGenerationError(
                    f"下载远程参考图失败: {type(exc).__name__}") from exc

        # Raw Base64 contains no server-side path and remains safe in restricted mode.
        try:
            return checked(base64.b64decode(img, validate=True), "")
        except (binascii.Error, ValueError):
            pass

        if not self.cfg.ref_image_local_files:
            raise RefImageSafetyError(
                "参考图本地路径被拒绝；如确需读取服务器文件，请显式设置 "
                "MUSE2API_REF_IMAGE_LOCAL_FILES=1")
        if os.path.isfile(img):
            try:
                if os.path.getsize(img) > MAX_REFERENCE_IMAGE_BYTES:
                    raise MuseGenerationError(
                        f"单个参考素材超过 {MAX_REFERENCE_IMAGE_BYTES // _MIB} MiB 限制")
                with open(img, "rb") as f:
                    return checked(f.read(MAX_REFERENCE_IMAGE_BYTES + 1),
                                   mimetypes.guess_type(img)[0] or "", name=img)
            except MuseGenerationError:
                raise
            except Exception as exc:
                raise MuseGenerationError(
                    f"读取本地参考图失败: {type(exc).__name__}") from exc
        raise MuseGenerationError("参考图必须是 URL、Data URL、本地图片或有效 Base64")

    def _clear_attachments(self):
        """清除聊天输入框里遗留的附件缩略图（兼容中/英文 UI）。"""
        try:
            self.page.js(
                "(function(){"
                "var btns=Array.from(document.querySelectorAll('button[aria-label]')).filter(function(b){"
                "var al=b.getAttribute('aria-label')||'';"
                "return /remove\\s*attachment|移除附件|删除附件|移除|删除/i.test(al);"
                "});"
                "btns.forEach(function(b){b.click();});"
                "Array.from(document.querySelectorAll('input[type=\"file\"]')).forEach(function(inp){inp.value='';});"
                "return btns.length;"
                "})()")
            time.sleep(0.3)
        except Exception:
            pass

    # 新版 muse 页面已没有 hatch-composer-placeholder-overlay，也不包 <form>：
    # 输入框所在容器是 textarea 往上第二层，附件的「Remove attachment」按钮在那里。
    # 旧结构（overlay / form）优先，新结构从 textarea 逐级向上找最近的一层。
    _COMPOSER_ROOTS_JS = """
        function __composerRoots(){
            var ov = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
            var legacy = ov ? (ov.closest('form') || ov.parentElement.parentElement.parentElement) : null;
            if (legacy) return [legacy];
            var ta = document.querySelector('textarea');
            if (!ta) return [];
            var form = ta.closest('form');
            if (form) return [form];
            var out = [], el = ta.parentElement;
            for (var i = 0; i < 4 && el && el !== document.body; i++) { out.push(el); el = el.parentElement; }
            return out;
        }
    """

    _FILE_INPUT_JS = "(function(){" + _COMPOSER_ROOTS_JS + """
        var inputs = Array.from(document.querySelectorAll('input[type="file"]'));
        var roots = __composerRoots();
        for (var r of roots) {
            var hit = inputs.find(function(x){ return r.contains(x); });
            if (hit) return hit;
        }
        return null;
    })()"""

    _ATTACHED_COUNT_JS = "(function(){" + _COMPOSER_ROOTS_JS + """
        var rx = /remove\\s*attachment|移除附件|删除附件/i;
        var bubble = '[class*=chat-user-bubble], [class*="group/msg"], [class*=hatch-chat-groupable-bubble]';
        var roots = __composerRoots();
        for (var r of roots) {
            var n = Array.from(r.querySelectorAll('button[aria-label]')).filter(function(b){
                return rx.test(b.getAttribute('aria-label') || '') && !b.closest(bubble);
            }).length;
            if (n) return n;
        }
        return 0;
    })()"""

    def _set_input_files(self, paths: list[str]):
        """用 CDP 直接把磁盘文件交给上传控件（大视频不再经 base64 注入页面）。"""
        res = self.page.send("Runtime.evaluate", {
            "expression": self._FILE_INPUT_JS, "returnByValue": False})
        object_id = (res.get("result", {}).get("result", {}) or {}).get("objectId")
        if not object_id:
            raise MuseGenerationError("找不到上传控件，已停止生成")
        self.page.send("DOM.setFileInputFiles",
                       {"files": paths, "objectId": object_id}, timeout=60)

    def _attach_images(self, image_data: list[str]) -> dict | None:
        """逐个附加参考素材（图片/视频/音频/文档），并确认全部进入输入框。

        返回 {"dir": 临时目录, "hashes": 素材 sha256 集合}；调用方在生成结束后
        删除临时目录（Chromium 在发送时才读取文件内容），并用 hashes 防止把
        刚上传的素材当成生成结果交付。
        """
        if len(image_data) > MAX_REFERENCE_IMAGES:
            raise MuseGenerationError(f"参考素材最多 {MAX_REFERENCE_IMAGES} 个")
        files = []
        total_bytes = 0
        for index, value in enumerate(image_data):
            if not value:
                continue
            b64, mime = self._normalize_image(value)
            if not b64:
                raise MuseGenerationError(f"第 {index + 1} 个参考素材读取失败，已停止生成")
            try:
                data = base64.b64decode(b64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise MuseGenerationError(f"第 {index + 1} 个参考素材编码无效") from exc
            total_bytes += len(data)
            if total_bytes > MAX_REFERENCE_TOTAL_BYTES:
                raise MuseGenerationError(
                    f"参考素材总大小超过 {MAX_REFERENCE_TOTAL_BYTES // _MIB} MiB 限制")
            files.append((index + 1, data, mime))
        if not files:
            return None

        self._clear_attachments()
        # Snap Chromium cannot read the host's /tmp; profile_dir is shared with it.
        os.makedirs(self.cfg.profile_dir, exist_ok=True)
        upload_dir = tempfile.mkdtemp(prefix="muse2api-refs-", dir=self.cfg.profile_dir)
        hashes = set()
        try:
            for index, data, mime in files:
                path = os.path.join(
                    upload_dir, f"reference_{index}{REFERENCE_MIME_EXT.get(mime, '.bin')}")
                with open(path, "wb") as f:
                    f.write(data)
                hashes.add(hashlib.sha256(data).hexdigest())
                self._set_input_files([path])
                time.sleep(0.35)
        except MuseGenerationError:
            shutil.rmtree(upload_dir, ignore_errors=True)
            raise
        except Exception as e:
            shutil.rmtree(upload_dir, ignore_errors=True)
            raise MuseGenerationError("附加参考素材失败，已停止生成") from e

        try:
            # A remove button proves attachment presence, not upstream processing success.
            deadline = time.monotonic() + 30.0
            attached_count = 0
            while time.monotonic() < deadline:
                attached_count = self.page.js(self._ATTACHED_COUNT_JS)
                if int(attached_count or 0) >= len(files):
                    break
                time.sleep(0.3)
            else:
                raise MuseGenerationError(
                    f"参考素材上传未确认（{int(attached_count or 0)}/{len(files)}），已停止生成")
            time.sleep(0.5)
            return {"dir": upload_dir, "hashes": hashes}
        except Exception:
            shutil.rmtree(upload_dir, ignore_errors=True)
            raise

    def _attach_image(self, image_data: str):
        """Backward-compatible single-reference wrapper."""
        self._attach_images([image_data])
    def _capture_thread_meta(self, base_agent_cnt: int = 0) -> dict:
        try:
            raw = self.page.js("""(function(baseCnt){
                var userBubbles = [].slice.call(document.querySelectorAll('div[class*="chat-user-bubble"], [class*="user-bubble"], [data-testid*="user-message"]'))
                    .filter(function(b){ return !/hatch-agent-bubble-bg|agent-bubble/.test(b.className || ''); });
                var lastUser = userBubbles.length ? userBubbles[userBubbles.length - 1] : null;
                var bs = [].slice.call(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
                    .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || ''); });
                var turnBs = lastUser
                    ? bs.filter(function(b){ return !!(lastUser.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); })
                    : (baseCnt > 0 && bs.length > baseCnt ? bs.slice(baseCnt) : (bs.length ? [bs[bs.length - 1]] : []));
                if (!turnBs.length && bs.length) turnBs = [bs[bs.length - 1]];
                var bubbles = [];
                var domOpts = [];
                var skipBtnRe = /^(copy|复制|重试|retry|like|dislike|share|下载|download|play|pause|播放|暂停|mute|unmute|静音)$/i;
                turnBs.forEach(function(b){
                    [].slice.call(b.querySelectorAll('button')).forEach(function(btn){
                        var t = (btn.innerText || '').trim();
                        if (t.length >= 2 && t.length <= 80 && !skipBtnRe.test(t) && domOpts.indexOf(t) < 0) {
                            domOpts.push(t);
                        }
                    });
                    var clone = b.cloneNode(true);
                    [].slice.call(clone.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"], video, audio')).forEach(function(n){ n.remove(); });
                    [].slice.call(clone.querySelectorAll('button')).forEach(function(btn){
                        var t = (btn.innerText || '').trim();
                        if (!t || skipBtnRe.test(t) || domOpts.indexOf(t) >= 0) btn.remove();
                    });
                    var txt = (clone.innerText || '').trim();
                    if (!txt && !b.querySelector('video, audio, img')) {
                        txt = (b.innerText || '').trim();
                    }
                    if (txt && !/^\\d+:\\d{2}(?:\\s*\\/\\s*\\d+:\\d{2})?$/.test(txt) && bubbles[bubbles.length - 1] !== txt) {
                        bubbles.push(txt);
                    }
                });
                return JSON.stringify({
                    thread_url: location.href || '',
                    bubbles: bubbles,
                    reply_text: bubbles.join('\\n\\n'),
                    options: domOpts
                });
            })(%d)""" % int(base_agent_cnt or 0))
            data = json.loads(raw) if raw else {}
            url = str(data.get("thread_url") or "")
            if "/thread/" not in url or url.rstrip("/").endswith("/thread/new"):
                url = ""
            bubbles = [str(x).strip() for x in (data.get("bubbles") or []) if str(x).strip()]
            reply_text = str(data.get("reply_text") or "\n\n".join(bubbles)).strip()
            return {
                "thread_url": url,
                "bubbles": bubbles,
                "reply_text": reply_text,
                "options": [str(x).strip() for x in (data.get("options") or []) if str(x).strip()],
            }
        except Exception:
            return {"thread_url": "", "bubbles": [], "reply_text": "", "options": []}

    def chat_turn(self, cookies: dict, prompt: str = "", timeout: int = 2400,
                  expires: dict | None = None, account_id: str | None = None,
                  on_progress=None, reference_images: list[str] | None = None,
                  stop_event=None, thread_url: str | None = None,
                  sync_only: bool = False) -> dict:
        """在 Muse 对话线程中进行真实多轮自由对话：完整采集单轮所有文本气泡与所有新增视频/图片/音频附件。"""
        deadline = time.monotonic() + timeout
        valid_thread = thread_url if (thread_url and "/thread/" in thread_url and not thread_url.rstrip("/").endswith("/thread/new")) else None
        self.ensure_page(cookies, expires, account_id=account_id, target_url=valid_thread)
        if valid_thread:
            t_wait = time.time() + 10.0
            prev_cnt, stable_ticks = -1, 0
            while time.time() < t_wait:
                self._scroll_bottom()
                cnt = self._agent_count()
                if cnt > 0 and cnt == prev_cnt:
                    stable_ticks += 1
                    if stable_ticks >= 2:
                        break
                else:
                    prev_cnt, stable_ticks = cnt, 0
                time.sleep(0.45)
        elif not sync_only:
            self.reset_thread(for_chat=False)
        self._scroll_bottom()

        if sync_only:
            raw_hist = self.page.js("""(function(){
                var skipBtnRe = /^(copy|复制|重试|retry|like|dislike|share|下载|download|play|pause|播放|暂停|mute|unmute|静音)$/i;
                var nodes = [].slice.call(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"], div[class*="chat-user-bubble"], [data-testid*="user-message"]'));
                var seen = new Set();
                var out = [];
                nodes.forEach(function(el){
                    if (seen.has(el)) return;
                    seen.add(el);
                    var cls = el.className || '';
                    var tid = el.getAttribute('data-testid') || '';
                    var isAgent = /hatch-agent-bubble-bg/.test(cls);
                    var isUser = !isAgent && (/chat-user-bubble|user-bubble/.test(cls) || /user-message/.test(tid));
                    if (!isAgent && !isUser) return;
                    var opts = [];
                    if (isAgent) {
                        [].slice.call(el.querySelectorAll('button')).forEach(function(btn){
                            var t = (btn.innerText || '').trim();
                            if (t.length >= 2 && t.length <= 80 && !skipBtnRe.test(t) && opts.indexOf(t) < 0) opts.push(t);
                        });
                    }
                    var clone = el.cloneNode(true);
                    [].slice.call(clone.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"], video, audio')).forEach(function(n){ n.remove(); });
                    if (isAgent) {
                        [].slice.call(clone.querySelectorAll('button')).forEach(function(btn){
                            var t = (btn.innerText || '').trim();
                            if (!t || skipBtnRe.test(t) || opts.indexOf(t) >= 0) btn.remove();
                        });
                    }
                    var txt = (clone.innerText || '').trim();
                    if (!txt || /^\\d+:\\d{2}(?:\\s*\\/\\s*\\d+:\\d{2})?$/.test(txt)) return;
                    if (out.length && out[out.length - 1].role === (isUser ? 'user' : 'muse') && out[out.length - 1].text === txt) return;
                    out.push({ role: isUser ? 'user' : 'muse', text: txt, options: opts });
                });
                return JSON.stringify({ thread_url: location.href || '', history: out });
            })()""")
            parsed_hist = json.loads(raw_hist) if raw_hist else {}
            cur_url = str(parsed_hist.get("thread_url") or valid_thread or "")
            return {
                "kind": "sync",
                "thread_url": cur_url if "/thread/" in cur_url else (valid_thread or ""),
                "history": parsed_hist.get("history") or [],
                "bubbles": [],
                "media_items": [],
                "steps": [],
                "reply_text": "",
                "options": [],
            }

        refs = list(reference_images or [])
        upload = self._attach_images(refs) if refs else None
        if not refs:
            self._clear_attachments()
        upload_hashes = (upload or {}).get("hashes") or set()

        try:
            atts_before = self.attachments()
            baseline_sources = {
                a.get(k)
                for a in atts_before
                for k in ("src", "vSrc", "iSrc", "aSrc")
                if a.get(k)
            }
            base_agent_cnt = self._agent_count()
            if time.monotonic() >= deadline:
                raise MuseGenerationError("对话准备超时，已停止发送")
            if self._send(prompt) not in ("clicked", "enter-sent"):
                raise MuseGenerationError("消息发送未确认，已停止发送")

            t_sent = time.time() + 6.0
            retried_send = False
            while time.time() < t_sent:
                time.sleep(0.45)
                if not self._composer_unsent():
                    break
                if not retried_send and time.time() + 3.0 >= t_sent:
                    retried_send = True
                    self._click_send()

            os.makedirs(self.cfg.media_dir, exist_ok=True)
            t_start = time.time()
            last_sig = None
            stable_ticks = 0
            progress_sent = 15
            final_snap: dict = {}

            while time.monotonic() < deadline:
                if stop_event is not None and stop_event.is_set():
                    raise MuseGenerationError("对话任务已取消")
                time.sleep(0.65)
                self._scroll_bottom()

                snap_raw = self.page.js("""(function(baseCnt, baselineList){
                    var baseSet = new Set(baselineList || []);
                    var skipBtnRe = /^(copy|复制|重试|retry|like|dislike|share|下载|download|play|pause|播放|暂停|mute|unmute|静音)$/i;
                    var hasStop = !!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
                        || document.querySelector('button[aria-label*="Stop" i]')
                        || document.querySelector('button[aria-label*="停止"]'));
                    var userBubbles = [].slice.call(document.querySelectorAll('div[class*="chat-user-bubble"], [class*="user-bubble"], [data-testid*="user-message"]'))
                        .filter(function(b){ return !/hatch-agent-bubble-bg|agent-bubble/.test(b.className || ''); });
                    var lastUser = userBubbles.length ? userBubbles[userBubbles.length - 1] : null;
                    var allAgent = [].slice.call(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
                        .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || ''); });
                    var turnBs = lastUser
                        ? allAgent.filter(function(b){ return !!(lastUser.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); })
                        : (allAgent.length > baseCnt ? allAgent.slice(baseCnt) : []);

                    var entries = [];
                    var domOpts = [];
                    turnBs.forEach(function(b){
                        [].slice.call(b.querySelectorAll('button')).forEach(function(btn){
                            var t = (btn.innerText || '').trim();
                            if (t.length >= 2 && t.length <= 80 && !skipBtnRe.test(t) && domOpts.indexOf(t) < 0) domOpts.push(t);
                        });
                        var clone = b.cloneNode(true);
                        [].slice.call(clone.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"], video, audio')).forEach(function(n){ n.remove(); });
                        [].slice.call(clone.querySelectorAll('button')).forEach(function(btn){
                            var t = (btn.innerText || '').trim();
                            if (!t || skipBtnRe.test(t) || domOpts.indexOf(t) >= 0) btn.remove();
                        });
                        var txt = (clone.innerText || '').trim();
                        if (txt && !/^\\d+:\\d{2}(?:\\s*\\/\\s*\\d+:\\d{2})?$/.test(txt)) {
                            entries.push({ el: b, type: 'text', text: txt });
                        }
                    });

                    var pendingVideo = false;
                    var seenSrc = new Set();
                    function checkMedia(el, tidHint) {
                        if (!el || el.closest('form, [class*="user-bubble"], [data-testid*="user-message"]')) return;
                        if (lastUser && !(lastUser.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
                        var tid = (tidHint || el.getAttribute('data-testid') || '').toLowerCase();
                        var v = el.querySelector('video') || (el.tagName === 'VIDEO' ? el : null);
                        var aud = el.querySelector('audio') || (el.tagName === 'AUDIO' ? el : null);
                        var img = el.querySelector('img') || (el.tagName === 'IMG' ? el : null);
                        var vSrc = v ? (v.currentSrc || v.src || '') : '';
                        var aSrc = aud ? (aud.currentSrc || aud.src || '') : '';
                        var iSrc = img ? (img.currentSrc || img.src || '') : '';
                        if (tid.includes('video') && !vSrc && !(iSrc && /\\.(mp4|webm|mov)(\\?|$)/i.test(iSrc))) {
                            if (!iSrc || !baseSet.has(iSrc)) pendingVideo = true;
                            return;
                        }
                        var kind = (vSrc || /\\.(mp4|webm|mov)(\\?|$)/i.test(iSrc)) ? 'video'
                            : (aSrc || tid.includes('audio')) ? 'audio'
                            : (iSrc ? 'image' : '');
                        var src = kind === 'video' ? (vSrc || iSrc) : kind === 'audio' ? aSrc : iSrc;
                        if (!kind || !src || baseSet.has(src) || seenSrc.has(src) || src.includes('avatar') || src.includes('emoji')) return;
                        seenSrc.add(src);
                        var primary = kind === 'video' ? (v || img) : kind === 'audio' ? aud : img;
                        entries.push({
                            el: el,
                            type: 'media',
                            kind: kind,
                            src: src,
                            tid: tid,
                            w: primary ? (primary.videoWidth || primary.naturalWidth || 0) : 0,
                            h: primary ? (primary.videoHeight || primary.naturalHeight || 0) : 0
                        });
                    }
                    document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').forEach(function(a){ checkMedia(a, a.getAttribute('data-testid')); });
                    document.querySelectorAll('div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video, div[class*="hatch-agent-bubble-bg"] audio, main audio').forEach(function(m){
                        checkMedia(m.parentElement || m, m.tagName === 'AUDIO' ? 'agent-audio' : 'agent-media');
                    });

                    entries.sort(function(a, b){
                        if (a.el === b.el) return 0;
                        return (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1;
                    });
                    var cleanItems = [];
                    entries.forEach(function(item){
                        if (item.type === 'text') {
                            if (cleanItems.length && cleanItems[cleanItems.length - 1].type === 'text' && cleanItems[cleanItems.length - 1].text === item.text) return;
                            cleanItems.push({ type: 'text', text: item.text });
                        } else {
                            cleanItems.push({ type: 'media', kind: item.kind, src: item.src, tid: item.tid, w: item.w, h: item.h });
                        }
                    });

                    var tail = document.body ? (document.body.innerText || '').slice(-900) : '';
                    return JSON.stringify({
                        hasStop: hasStop,
                        pendingVideo: pendingVideo,
                        items: cleanItems,
                        options: domOpts,
                        thread_url: location.href || '',
                        tail: tail
                    });
                })(%d, %s)""" % (int(base_agent_cnt or 0), json.dumps(list(baseline_sources))))

                snap = json.loads(snap_raw) if snap_raw else {}
                has_stop = bool(snap.get("hasStop"))
                pending_video = bool(snap.get("pendingVideo"))
                items = snap.get("items") or []
                tail = snap.get("tail") or ""
                elapsed = time.time() - t_start

                if re.search(r"额度不足|积分不足|out of credits|达到上限|token limit", tail, re.I):
                    raise MuseGenerationError("账号额度不足")

                text_bubbles = [it["text"] for it in items if it.get("type") == "text" and it.get("text")]
                media_entries = [it for it in items if it.get("type") == "media" and it.get("src")]

                if on_progress:
                    if pending_video:
                        pct = 60 if elapsed > 45 else 45
                        self._emit_progress(on_progress, pct, "Muse 正在对话中生成视频画面，完成后自动上画布...")
                        progress_sent = max(progress_sent, pct)
                    elif has_stop and text_bubbles:
                        preview_line = re.sub(r"\s+", " ", text_bubbles[-1]).strip()[:38]
                        self._emit_progress(on_progress, max(progress_sent, 35), f"Muse 正在回复：{preview_line}...")
                        progress_sent = max(progress_sent, 35)
                    elif has_stop and progress_sent < 25:
                        self._emit_progress(on_progress, 25, "Muse 正在思考与处理你的消息...")
                        progress_sent = 25

                has_any_reply = bool(text_bubbles) or bool(media_entries)
                if has_any_reply and not has_stop and not pending_video:
                    sig = json.dumps(items, ensure_ascii=False)
                    if sig == last_sig:
                        stable_ticks += 1
                    else:
                        last_sig = sig
                        stable_ticks = 0
                    joined_txt = "\n\n".join(text_bubbles)
                    # 若文字明确说正在生成/已生成但媒体卡片尚未挂载，多等一会儿以防漏抓图片/视频
                    need_ticks = 22 if (not media_entries and self._media_status_pending(joined_txt)) else 4
                    if stable_ticks >= need_ticks:
                        final_snap = snap
                        break
                else:
                    stable_ticks = 0

            if not final_snap:
                raise MuseGenerationError("等待 Muse 对话回复超时")

            items = final_snap.get("items") or []
            bubbles: list[str] = []
            media_items: list[dict] = []
            steps: list[dict] = []

            has_media_to_pull = any(it.get("type") == "media" for it in items)
            if has_media_to_pull:
                self._emit_progress(on_progress, 88, "Muse 已生成媒体文件，正在回传并自动同步到画布...")

            for it in items:
                if it.get("type") == "text":
                    txt = str(it.get("text") or "").strip()
                    if txt:
                        bubbles.append(txt)
                        steps.append({"type": "text", "text": txt})
                elif it.get("type") == "media":
                    m_kind = it.get("kind") or "image"
                    m_src = it.get("src") or ""
                    if not m_src:
                        continue
                    data = mime = url = None
                    try:
                        data, mime, url = self.extract_bytes(m_src, expect="video" if m_kind == "video" else "image")
                    except Exception:  # noqa: BLE001
                        self._debug_dump("chat-extract-fail")
                    if data and hashlib.sha256(data).hexdigest() in upload_hashes:
                        continue
                    saved_item = None
                    if data:
                        if m_kind == "image":
                            hi_res = self._try_lightbox_fullres(m_src, len(data), upload_hashes)
                            if hi_res:
                                saved_item = {
                                    "kind": "image",
                                    "filename": hi_res["filename"],
                                    "size": hi_res["size"],
                                    "mime": hi_res.get("mime") or "image/png",
                                    "w": hi_res.get("w") or it.get("w") or 0,
                                    "h": hi_res.get("h") or it.get("h") or 0,
                                }
                        if not saved_item:
                            if m_kind == "audio":
                                ext = ".mp3"
                                for k_ext, v_ext in (("wav", ".wav"), ("mp3", ".mp3"), ("mpeg", ".mp3"), ("ogg", ".ogg"), ("opus", ".opus"), ("m4a", ".m4a"), ("mp4", ".m4a"), ("aac", ".aac")):
                                    if k_ext in (mime or "").lower() or (url or "").lower().endswith(v_ext):
                                        ext = v_ext
                                        break
                            else:
                                ext = self._pick_ext(mime, url, m_kind)
                            name = f"{uuid.uuid4().hex}{ext}"
                            dst = os.path.join(self.cfg.media_dir, name)
                            with open(dst, "wb") as f:
                                f.write(data)
                            real_kind = "video" if ext in (".mp4", ".webm", ".mov") else ("audio" if ext in (".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus") else "image")
                            saved_item = {
                                "kind": real_kind,
                                "filename": name,
                                "size": len(data),
                                "mime": mime or "",
                                "w": it.get("w") or 0,
                                "h": it.get("h") or 0,
                            }
                    else:
                        dl_path = self._download_fallback(m_src)
                        if dl_path:
                            with open(dl_path, "rb") as f:
                                digest = hashlib.sha256(f.read()).hexdigest()
                            if digest in upload_hashes:
                                os.remove(dl_path)
                                continue
                            ext = os.path.splitext(dl_path)[1].lower() or (".mp4" if m_kind == "video" else ".png")
                            name = f"{uuid.uuid4().hex}{ext}"
                            dst = os.path.join(self.cfg.media_dir, name)
                            shutil.move(dl_path, dst)
                            real_kind = "video" if ext in (".mp4", ".webm", ".mov") else ("audio" if ext in (".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus") else "image")
                            saved_item = {
                                "kind": real_kind,
                                "filename": name,
                                "size": os.path.getsize(dst),
                                "mime": mimetypes.guess_type(dst)[0] or "",
                                "w": it.get("w") or 0,
                                "h": it.get("h") or 0,
                            }
                    if saved_item:
                        idx = len(media_items)
                        media_items.append(saved_item)
                        steps.append({"type": "media", "media_index": idx})

            cur_url = str(final_snap.get("thread_url") or "")
            if "/thread/" not in cur_url or cur_url.rstrip("/").endswith("/thread/new"):
                cur_url = valid_thread or ""
            reply_text = "\n\n".join(bubbles).strip()
            dom_opts = [str(x).strip() for x in (final_snap.get("options") or []) if str(x).strip()]
            final_opts = dom_opts or self._extract_muse_options(reply_text)
            primary_media = media_items[0] if media_items else None

            return {
                "kind": primary_media["kind"] if primary_media else "text",
                "filename": primary_media["filename"] if primary_media else "",
                "size": primary_media["size"] if primary_media else 0,
                "bubbles": bubbles,
                "media_items": media_items,
                "steps": steps,
                "reply_text": reply_text,
                "options": final_opts,
                "thread_url": cur_url,
            }
        finally:
            if upload:
                shutil.rmtree(upload["dir"], ignore_errors=True)

    # ---------------- 主流程 ----------------
    def retrieve_video(self, account, thread_url, prompt, timeout):
        """Read only the matching turn. Never enter the composer or the resend loop."""
        deadline = time.monotonic() + timeout
        self.ensure_page(account["cookies"], account.get("cookies_exp"), account_id=account["id"], target_url=thread_url)
        while time.monotonic() < deadline:
            self._scroll_bottom()
            turn = self.page.js("""(() => {
                const log = document.querySelector('#hatch-chat-scroll, [role="log"]');
                const user = log?.querySelectorAll('div[class*="chat-user-bubble"], [data-testid*="user-message"]');
                return {url: location.origin + location.pathname, text: user?.[user.length-1]?.innerText || ''};
            })()""")
            if turn and turn["url"].rstrip("/") == thread_url and turn["text"]:
                if "".join(prompt.split()) != "".join(turn["text"].split()):
                    raise MuseGenerationError("原对话已变化，无法确认视频归属，请打开 Muse 核对")
                att = next((a for a in reversed(self.attachments()) if a.get("afterLastUser") and a.get("vSrc")), None)
                if not att:
                    att = self._open_turn_video(True)
                if att and att.get("vSrc"):
                    data, mime, url = self.extract_bytes(att["vSrc"], expect="video", retries=1)
                    if not data or not (data[4:8] == b"ftyp" or data.startswith(bytes.fromhex("1a45dfa3"))):
                        raise MuseGenerationError("原视频文件格式异常")
                    name = uuid.uuid4().hex + (".mp4" if data[4:8] == b"ftyp" else ".webm")
                    os.makedirs(self.cfg.media_dir, exist_ok=True)
                    with open(os.path.join(self.cfg.media_dir, name), "wb") as f:
                        f.write(data)
                    return {"filename": name, "size": len(data), "kind": "video", "thread_url": thread_url}
            time.sleep(3)
        raise MuseGenerationError("原对话暂未找到对应成片")

    def generate(self, cookies: dict, prompt: str, expect: str = "image",
                 timeout: int = 240, expires: dict | None = None, account_id: str | None = None,
                 on_progress=None, reference_image: str | None = None,
                 reference_images: list[str] | None = None,
                 stop_event=None, thread_url: str | None = None,
                 allow_text_only: bool = False) -> dict:
        deadline = time.monotonic() + timeout
        if expect == "video" and account_id and not thread_url and self.page is None:
            self.resume_chat_context(account_id, cookies, expires)
        self.ensure_page(cookies, expires, account_id=account_id, target_url=thread_url)
        if thread_url:
            # 等待历史对话气泡与附件完全渲染稳定，再记录基线并发送追问
            t_wait = time.time() + 10.0
            prev_cnt, stable_ticks = -1, 0
            while time.time() < t_wait:
                self._scroll_bottom()
                cnt = self._agent_count()
                if cnt > 0 and cnt == prev_cnt:
                    stable_ticks += 1
                    if stable_ticks >= 2:
                        break
                else:
                    prev_cnt, stable_ticks = cnt, 0
                time.sleep(0.5)
        else:
            self.reset_thread(for_chat=False)
        self._scroll_bottom()
        refs = list(reference_images or ([] if not reference_image else [reference_image]))
        if expect == "video":
            self._emit_progress(on_progress, 17, "正在上传参考素材…" if refs else "正在准备发送指令…")
        upload = self._attach_images(refs) if refs else None
        if not refs:
            self._clear_attachments()
        try:
            res = self._generate_attached(prompt, expect, deadline, on_progress,
                                          stop_event, (upload or {}).get("hashes") or set(),
                                          allow_text_only=allow_text_only,
                                          is_followup=bool(thread_url))
            meta = self._capture_thread_meta()
            if meta.get("thread_url") and not res.get("thread_url"):
                res["thread_url"] = meta["thread_url"]
            if meta.get("reply_text") and not res.get("reply_text"):
                res["reply_text"] = meta["reply_text"]
            return res
        finally:
            if upload:
                shutil.rmtree(upload["dir"], ignore_errors=True)

    def _generate_attached(self, prompt: str, expect: str, deadline: float,
                           on_progress, stop_event, upload_hashes: set,
                           allow_text_only: bool = False, is_followup: bool = False) -> dict:
        atts_before = self.attachments()
        baseline_sources = {a.get(k) for a in atts_before for k in ("src", "vSrc", "iSrc") if a.get(k)}
        base = atts_before[-1] if atts_before else {}
        baseline_src = base.get("src") or ""
        base_agent_cnt = self._agent_count()
        base_agent_txt = self._capture_thread_meta().get("reply_text") or "" if is_followup else ""
        if time.monotonic() >= deadline:
            raise MuseGenerationError("任务准备超时，已停止发送")
        if self._send(prompt) not in ("clicked", "enter-sent"):
            raise MuseGenerationError("提示词发送未确认，已停止生成")
        if expect == "video":
            self._emit_progress(on_progress, 20, "已发送指令，等待 Muse 响应…")
        if is_followup:
            # 确认追问消息已真正离开输入框（若仍留在输入框则补点一次发送）
            t_sent = time.time() + 6.0
            retried_send = False
            while time.time() < t_sent:
                time.sleep(0.5)
                if not self._composer_unsent():
                    break
                if not retried_send and time.time() + 3.0 >= t_sent:
                    retried_send = True
                    self._click_send()
        os.makedirs(self.cfg.media_dir, exist_ok=True)
        # 页面若把刚上传的素材渲染成"结果"，按哈希识别出来并继续等待真正的成品
        while time.monotonic() < deadline:
            if stop_event is not None and stop_event.is_set():
                raise MuseGenerationError("任务已取消")
            att = self._wait_attachment(
                baseline_src, max(0, deadline - time.monotonic()), expect, on_progress=on_progress,
                base_agent_cnt=base_agent_cnt, base_att_cnt=len(atts_before),
                stop_event=stop_event, baseline_sources=baseline_sources,
                allow_text_only=allow_text_only, is_followup=is_followup,
                base_agent_txt=base_agent_txt
            )
            if not att:
                self._debug_dump("no-attachment")
                raise MuseGenerationError("等待生成超时，未出现新的生成结果")
            if att.get("_text_only"):
                return {
                    "kind": "text",
                    "reply_text": att.get("reply_text") or "",
                    "options": att.get("options") or [],
                }

            data = mime = url = None
            selected_src = (att.get("vSrc") if expect == "video" else None) or att.get("src") or ""
            if expect == "video":
                self._emit_progress(
                    on_progress,
                    88,
                    "已发现视频，正在保存到本机…",
                )
            else:
                self._emit_progress(on_progress, 88, "图片已生成，正在提取高清原图...")
            try:
                data, mime, url = self.extract_bytes(selected_src, expect=expect)
            except Exception:  # noqa: BLE001
                self._debug_dump("extract-fail")

            if data and hashlib.sha256(data).hexdigest() in upload_hashes:
                log.warning("命中的附件是本次上传的参考素材，忽略并继续等待: %s", selected_src[:80])
                baseline_sources |= {att.get(k) for k in ("src", "vSrc", "iSrc") if att.get(k)}
                time.sleep(0.1)
                continue

            if data:
                # 对生成图片统一尝试打开灯箱提取原图或触发右上角下载，确保拿到真实原图而非气泡预览图
                if expect == "image":
                    hi_res = self._try_lightbox_fullres(selected_src, len(data), upload_hashes)
                    if hi_res:
                        return hi_res
                ext = self._pick_ext(mime, url, expect)
                name = f"{uuid.uuid4().hex}{ext}"
                dst = os.path.join(self.cfg.media_dir, name)
                with open(dst, "wb") as f:
                    f.write(data)
                kind = "video" if ext in (".mp4", ".webm", ".mov") else "image"
                if expect == "video" and kind != "video":
                    raise MuseGenerationError(f"期望生成视频，但提取成品类型为图片 ({ext})，拒绝以图片冒充视频交付")
                return {"path": dst, "filename": name, "size": len(data), "ext": ext, "mime": mime,
                        "kind": kind,
                        "via": "blob", "attachment": att.get("tid"),
                        "w": att.get("w"), "h": att.get("h")}

            if expect == "video":
                self._emit_progress(
                    on_progress,
                    92,
                    "正在通过浏览器下载成片…",
                )
            path = self._download_fallback(selected_src)
            if not path:
                raise MuseGenerationError("已生成但未能取回文件")
            with open(path, "rb") as f:
                digest = hashlib.sha256(f.read()).hexdigest()
            if digest in upload_hashes:
                os.remove(path)
                log.warning("下载到的文件是本次上传的参考素材，忽略并继续等待")
                baseline_sources |= {att.get(k) for k in ("src", "vSrc", "iSrc") if att.get(k)}
                time.sleep(0.1)
                continue
            ext = os.path.splitext(path)[1].lower() or ".bin"
            name = f"{uuid.uuid4().hex}{ext}"
            dst = os.path.join(self.cfg.media_dir, name)
            shutil.move(path, dst)
            kind = "video" if ext in (".mp4", ".webm", ".mov") else "image"
            if expect == "video" and kind != "video":
                raise MuseGenerationError(f"期望生成视频，但下载成品类型为图片 ({ext})，拒绝以图片冒充视频交付")
            return {"path": dst, "filename": name, "size": os.path.getsize(dst), "ext": ext, "mime": "",
                    "kind": kind,
                    "via": "download", "attachment": att.get("tid"),
                    "w": att.get("w"), "h": att.get("h")}
        raise MuseGenerationError("页面只返回了本次上传的参考素材，未出现新的生成结果")

    @staticmethod
    def _pick_ext(mime: str, url: str, expect: str) -> str:
        m = (mime or "").lower()
        for key, ext in (("mp4", ".mp4"), ("webm", ".webm"), ("png", ".png"),
                         ("jpeg", ".jpg"), ("jpg", ".jpg"), ("webp", ".webp"),
                         ("gif", ".gif")):
            if key in m:
                return ext
        for e in (".mp4", ".webm", ".png", ".jpg", ".webp"):
            if e in (url or "").lower():
                return e
        return ".mp4" if expect == "video" else ".png"

    def _debug_dump(self, tag: str):
        try:
            info = self.page.js(
                "JSON.stringify({atts:[...document.querySelectorAll('" + ATT_SEL + "')]"
                ".map(function(a){var m=a.querySelector('img,video');return {"
                "tid:a.getAttribute('data-testid'),"
                "src:m?(m.currentSrc||m.src||'').slice(0,60):''};}),"
                "buttons:[...document.querySelectorAll('button,[role=button]')]"
                ".filter(b=>b.offsetParent!==null)"
                ".map(b=>b.getAttribute('aria-label')||b.innerText.trim().slice(0,20))"
                ".filter(Boolean).slice(-40),"
                "tail:document.body.innerText.slice(-500)})")
            with open(os.path.join(self.cfg.data_dir, f"debug-{tag}.json"), "w",
                      encoding="utf-8") as f:
                f.write(str(info))
        except Exception:  # noqa: BLE001
            pass
