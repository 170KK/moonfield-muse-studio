"""muse2api — 把 Muse(muse.ai) 网页免费账号的对话/生图/生视频额度反代成 API。

OpenAI 兼容:
  POST /v1/chat/completions          （文本 / 代码对话，支持 stream，可接 Codex）
  POST /v1/images/generations
  POST /v1/videos  +  GET /v1/videos/{task_id}
  GET  /v1/models
  GET  /v1/media/{name}

管理（前端账号池管理页面在 GET /）:
  GET    /admin/status
  GET    /admin/accounts
  POST   /admin/accounts            （单条 / 批量文本 / 批量数组）
  PATCH  /admin/accounts/{id}       （改标签、启用/禁用）
  DELETE /admin/accounts/{id}
  POST   /admin/accounts/{id}/test  （真实打开 muse.ai 验证会话是否有效）
  POST   /admin/accounts/{id}/relogin
  GET    /admin/tasks               （任务记录）
  DELETE /admin/tasks/{id}  |  POST /admin/tasks/clear
  GET    /admin/media  |  POST /admin/media/delete  |  DELETE /admin/media/{name}
  GET    /admin/extension           （浏览器扩展 zip，用来取 cookie）
  GET    /admin/cookie-helper       （命令行取 cookie 脚本，进阶）
"""
from __future__ import annotations

from typing import Any

import asyncio
import copy
from contextlib import contextmanager
import base64
import collections
import binascii
import io
import hashlib
import json
import logging
import os
import re
import shutil
import threading
import time
import uuid
import zipfile

from fastapi import Body, Depends, FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import (FileResponse, HTMLResponse, JSONResponse,
                               Response, StreamingResponse)
from pydantic import model_validator, BaseModel, Field, SecretStr, field_validator

from config import CFG
from engine import (ESSENTIAL_COOKIES, MAX_REFERENCE_IMAGE_BYTES,
                    MAX_REFERENCE_IMAGES, MAX_REFERENCE_TOTAL_BYTES,
                    REFERENCE_MIME_EXT, MuseAuthError, MuseEngine, MuseGenerationError,
                    MuseModelRefusalError, MuseNeedInputError, RefImageSafetyError, reference_kind)
from engine import MuseProxyError, MuseSessionUnavailable
from store import Store, account_expiry, min_expiry
from generation_timing import QueuePolicy, QueueSettings, TaskTiming
from proxy import normalize_server, request_proxy_context, split_proxy_url
from thumbnails import (VIDEO_FORMATS, ThumbnailUnavailable, clear_thumbnail,
                        source_version, video_thumbnail)

import sys
log = logging.getLogger("muse2api")
log.setLevel(logging.INFO)
if not log.handlers:
    _h = logging.StreamHandler(sys.stdout)
    _h.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s"))
    log.addHandler(_h)

CFG.ensure_dirs()
app = FastAPI(title="muse2api", version="1.6.11")

# Cookie 助手脚本从 muse.ai 页面发起导入请求，需要放行该来源；
# 浏览器扩展从 chrome-extension:// 发起，也一并放行。
#
# 这里直接放行所有来源：本服务用 Bearer Key 鉴权、不依赖 Cookie，
# 放行来源不会带来越权风险；反之如果把来源限死，浏览器端的智能体
# （Open WebUI / LobeChat / 各种 Web 客户端）会被 CORS 拦住用不了。
_origins = [o.strip() for o in (CFG.cors_origins or "").split(",") if o.strip()]
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402

app.add_middleware(CORSMiddleware,
                   allow_origins=["*"],
                   allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
                   allow_headers=["*"],
                   expose_headers=["*"],
                   max_age=600)

store = Store(CFG)
engine = MuseEngine(CFG)
engine.proxy_resolver = lambda aid: (store.get_account(aid) or {}).get("proxy")


class ConcurrencyLock:
    """多账号并发调度锁。
    由总并发上限（可用账号数 × 单账号并发数）限制最大并发槽位；
    使用 Condition 实现，支持运行时动态调整并发上限而不影响在途任务释放。"""
    def __init__(self, limit: int = 2):
        self.limit = max(1, int(limit))
        self._cond = threading.Condition()
        self._active_count = 0

    def acquire(self, blocking: bool = True, timeout: float | None = -1) -> bool:
        if timeout is None:
            timeout = -1
        deadline = None if timeout < 0 else time.monotonic() + timeout
        with self._cond:
            while self._active_count >= self.limit:
                if not blocking:
                    return False
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return False
                    self._cond.wait(timeout=remaining)
                else:
                    self._cond.wait(timeout=0.5)
            self._active_count += 1
            return True

    def release(self):
        with self._cond:
            if self._active_count > 0:
                self._active_count -= 1
            self._cond.notify_all()

    def locked(self) -> bool:
        with self._cond:
            return self._active_count > 0

    def __enter__(self):
        self.acquire()
        return self

    def set_limit(self, limit: int):
        new_limit = max(1, min(50, int(limit)))
        with self._cond:
            self.limit = new_limit
            self._cond.notify_all()

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.release()


class AccountPoolManager:
    """账号并发调度管理器：支持单账号 1~5 条并发，多账号同时并行（总并发 = 账号数 × 单账号并发）。"""
    def __init__(self, store_instance):
        self.store = store_instance
        self.inflight_counts: dict[str, int] = {}
        self.max_per_account: int = 1
        self.cond = threading.Condition()

    @property
    def busy_accounts(self) -> set[str]:
        return {aid for aid, cnt in self.inflight_counts.items() if cnt > 0}

    def inflight_count(self, account_id: str) -> int:
        return self.inflight_counts.get(account_id, 0)

    def mark_busy(self, account_id: str):
        self.inflight_counts[account_id] = self.inflight_counts.get(account_id, 0) + 1

    def set_max_per_account(self, limit: int):
        with self.cond:
            self.max_per_account = max(1, min(5, int(limit)))
            self.cond.notify_all()

    def acquire(self, account_id: str | None = None, preferred_id: str | None = None,
                rotate: bool = True, force_rotate: bool = False,
                timeout: float | None = 60.0, record_use: bool = True) -> dict:
        deadline = None if timeout is None else time.monotonic() + timeout
        with self.cond:
            while True:
                remaining = None if deadline is None else deadline - time.monotonic()
                if remaining is not None and remaining <= 0:
                    raise MuseGenerationError("等待空闲账号超时，当前所有账号均处于繁忙中")

                if account_id:
                    acc = self.store.get_account(account_id)
                    if not acc or not acc.get("enabled", True):
                        raise MuseAuthError(f"指定账号 {account_id} 不存在或已禁用")
                    if self.inflight_counts.get(account_id, 0) < self.max_per_account:
                        self.mark_busy(account_id)
                        return acc
                else:
                    saturated = {aid for aid, cnt in self.inflight_counts.items() if cnt >= self.max_per_account}
                    # 优先分配给当前在途任务数为 0 的空闲账号，实现多账号均衡并发
                    busy_any = {aid for aid, cnt in self.inflight_counts.items() if cnt > 0}
                    pref = preferred_id if preferred_id not in saturated else None
                    acc = self.store.pick_account(
                        preferred_id=pref if pref not in busy_any else None,
                        rotate=rotate,
                        force_rotate=force_rotate,
                        exclude_ids=busy_any,
                        record_use=record_use,
                    )
                    if not acc and self.max_per_account > 1:
                        acc = self.store.pick_account(
                            preferred_id=pref,
                            rotate=rotate,
                            force_rotate=force_rotate,
                            exclude_ids=saturated,
                            record_use=record_use,
                        )
                    if acc:
                        self.mark_busy(acc["id"])
                        return acc

                if not account_id and not self.store.assignable_accounts():
                    raise MuseAuthError("没有可用的 Muse 账号，请在号池中重新登录异常账号或添加账号")

                self.cond.wait(timeout=0.5 if remaining is None else min(remaining, 0.5))

    def release(self, account_id: str | None):
        if not account_id:
            return
        with self.cond:
            cur = self.inflight_counts.get(account_id, 0)
            if cur <= 1:
                self.inflight_counts.pop(account_id, None)
            else:
                self.inflight_counts[account_id] = cur - 1
            self.cond.notify_all()


GEN_LOCK = ConcurrencyLock(limit=CFG.max_concurrency)
ACCOUNT_POOL = AccountPoolManager(store)
IMAGE_TASK_LOCK = threading.Lock()
QUEUE_POLICY = QueuePolicy(os.path.join(CFG.data_dir, "generation-queue.json"))
BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _bind_account_proxy(account: dict):
    """Pin the selected account's route for the whole operation, including retries."""
    if hasattr(engine, "_ensure_local"):
        engine._ensure_local().proxy_snapshot = copy.deepcopy(account.get("proxy")) or None


def _clear_account_proxy():
    if hasattr(engine, "_ensure_local"):
        local = engine._ensure_local()
        if hasattr(local, "proxy_snapshot"):
            del local.proxy_snapshot


def _account_proxy(account: dict):
    if hasattr(engine, "_ensure_local"):
        local = engine._ensure_local()
        if hasattr(local, "proxy_snapshot"):
            return local.proxy_snapshot
    return account.get("proxy")


@contextmanager
def _account_operation(aid: str):
    """Maintenance and settings share the same account lease as generation."""
    with ACCOUNT_POOL.cond:
        account = store.get_account(aid)
        if not account:
            raise HTTPException(404, "账号不存在")
        if ACCOUNT_POOL.inflight_count(aid) > 0:
            raise HTTPException(409, "账号正在执行任务或检测，请稍后再试")
        ACCOUNT_POOL.mark_busy(aid)
        account = copy.deepcopy(account)
    try:
        _bind_account_proxy(account)
        yield account
    finally:
        try:
            engine.close_current_page()
        finally:
            _clear_account_proxy()
            ACCOUNT_POOL.release(aid)


# ------------------------- OpenAI 风格的错误响应 -------------------------
# 各类智能体基本都按 OpenAI 的 {"error": {"message": ...}} 取错误信息；
# FastAPI 默认返回的是 {"detail": ...}，客户端会读不到原因、只显示"未知错误"。
# 所以 /v1/* 统一转成 OpenAI 格式，管理接口保持原样（前端依赖 detail）。
def _err_type(status: int) -> str:
    if status == 404:
        return "not_found_error"
    if status == 429:
        return "rate_limit_error"
    if status >= 500:
        return "server_error"
    return "invalid_request_error"


@app.exception_handler(HTTPException)
async def _http_exc(request: Request, exc: HTTPException):
    if request.url.path.startswith("/v1/"):
        return JSONResponse(
            status_code=exc.status_code,
            content={"error": {"message": str(exc.detail),
                               "type": _err_type(exc.status_code),
                               "param": None, "code": exc.status_code}},
            headers=getattr(exc, "headers", None))
    return JSONResponse(status_code=exc.status_code,
                        content={"detail": exc.detail},
                        headers=getattr(exc, "headers", None))


@app.exception_handler(RequestValidationError)
async def _validation_exc(request: Request, exc: RequestValidationError):
    # Never echo user-supplied proxy credentials in validation errors.
    errors = [{k: v for k, v in error.items() if k not in ("input", "ctx")}
              for error in exc.errors()]
    if request.url.path.startswith("/v1/"):
        return JSONResponse(status_code=422, content={"error": {
            "message": "请求参数校验失败：" + str(errors)[:400],
            "type": "invalid_request_error", "param": None, "code": 422}})
    return JSONResponse(status_code=422, content={"detail": errors})

MODELS = [
    {"id": "muse-spark", "object": "model", "owned_by": "muse",
     "description": "Muse Spark —— 文本 / 代码对话（网页免费额度，支持流式）"},
    {"id": "muse-image", "object": "model", "owned_by": "muse",
     "description": "Muse Image —— 文生图 / 图像编辑（网页免费额度）"},
    {"id": "muse-video", "object": "model", "owned_by": "muse",
     "description": "Muse Video —— 文生视频 / 图生视频（网页免费额度）"},
]

# 下游（Codex / Cline / 各种客户端）习惯按 OpenAI、Anthropic 的名字传模型，
# 这里统一映射到 muse 的真实能力上。
#
# 说明：muse.ai 网页是自动路由的 agent，对外**没有可枚举的模型清单**，
# 能稳定调用的就是三条真实能力 —— Muse Spark（语言/代码）、
# Muse Image（生图）、Muse Video（生视频）。别名只是让下游不用改配置。
MODEL_ALIASES = {
    # ---- 文本 / 代码 → muse-spark ----
    "muse-text": "muse-spark", "muse-chat": "muse-spark", "muse-llm": "muse-spark",
    "koda": "muse-spark",
    "gpt-3.5-turbo": "muse-spark", "gpt-4": "muse-spark", "gpt-4-turbo": "muse-spark",
    "gpt-4o": "muse-spark", "gpt-4o-mini": "muse-spark", "gpt-4.1": "muse-spark",
    "gpt-4.1-mini": "muse-spark", "gpt-5": "muse-spark", "gpt-5-codex": "muse-spark",
    "o1": "muse-spark", "o1-mini": "muse-spark", "o3": "muse-spark",
    "o3-mini": "muse-spark", "o4-mini": "muse-spark",
    "codex": "muse-spark", "codex-mini-latest": "muse-spark",
    "claude-3-5-sonnet": "muse-spark", "claude-3-5-sonnet-latest": "muse-spark",
    "claude-3-7-sonnet": "muse-spark", "claude-sonnet-4": "muse-spark",
    "claude-opus-4": "muse-spark", "claude-3-opus": "muse-spark",
    "claude-3-haiku": "muse-spark",
    "deepseek-chat": "muse-spark", "deepseek-coder": "muse-spark",
    "deepseek-reasoner": "muse-spark", "qwen-coder": "muse-spark",
    "gemini-2.5-pro": "muse-spark", "gemini-2.5-flash": "muse-spark",
    # ---- 生图 → muse-image ----
    "muse-img": "muse-image", "dall-e": "muse-image", "dall-e-3": "muse-image",
    "gpt-image-1": "muse-image", "flux": "muse-image", "midjourney": "muse-image",
    # ---- 生视频 → muse-video ----
    "muse-vid": "muse-video", "muse-videos": "muse-video",
    "sora": "muse-video", "sora-2": "muse-video", "veo": "muse-video",
    "veo-3": "muse-video", "kling": "muse-video", "runway": "muse-video",
}


def resolve_model(name: str | None, default: str = "muse-image") -> str:
    n = (name or "").strip().lower()
    return MODEL_ALIASES.get(n, n or default)


# ------------------------- 鉴权 -------------------------
def auth(authorization: str | None = Header(default=None)):
    if not CFG.api_key:
        return True
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "缺少 Authorization: Bearer <key>")
    parts = authorization.split(None, 1)
    token = parts[1].strip() if len(parts) > 1 else ""
    if not token or token != CFG.api_key:
        raise HTTPException(401, "API key 无效")
    return True


# ------------------------- 请求模型 -------------------------

def _persist_session_cookies(acc_id: str, cookies: dict, cookies_exp: dict | None) -> None:
    """Merge cookies rotated by muse.ai into storage without confirming the session."""
    acc = store.get_account(acc_id)
    if not acc or not cookies:
        return
    merged = {**(acc.get("cookies") or {}), **{k: v for k, v in cookies.items() if v}}
    exps = {**(acc.get("cookies_exp") or {}),
            **{k: v for k, v in (cookies_exp or {}).items() if v}}
    if merged == (acc.get("cookies") or {}) and exps == (acc.get("cookies_exp") or {}):
        return
    # synced_at / last_keepalive mean "session confirmed"; rotation alone does not.
    store.update_account(acc_id, cookies=merged, cookies_exp=exps)


engine.cookie_sink = _persist_session_cookies


def _renew_and_persist(acc_id: str, wake_vm: bool = True, force: bool = False) -> dict | None:
    """调用 /api/session 续签账号 cookie 并写回 store，返回最新账号 dict。
    近期（10分钟内）已续签且状态正常的账号直接复用，避免每次请求阻塞 2~3 秒 HTTP 往返。"""
    acc = store.get_account(acc_id)
    if not acc or not acc.get("cookies"):
        return acc
    now = time.time()
    last_sync = max(
        int(acc.get("synced_at") or 0),
        int(acc.get("last_keepalive") or 0),
        int(engine._last_http_renew.get(acc_id, 0)),
    )
    if not force and acc.get("ok") is True and (now - last_sync) < 600:
        engine._last_http_renew[acc_id] = last_sync
        return acc
    try:
        res = engine.renew_session_http(acc["cookies"], acc.get("cookies_exp"), wake_vm=wake_vm,
                                        **({"proxy": _account_proxy(acc)} if _account_proxy(acc) else {}))
        engine._last_http_renew[acc_id] = now
        if res.get("cookies"):
            store.update_account(acc_id, cookies=res["cookies"],
                                 cookies_exp=res.get("cookies_exp"),
                                 vm_id=res.get("vm_id") or acc.get("vm_id"),
                                 ok=True if res.get("ok") else acc.get("ok"),
                                 synced_at=int(now))
            store.touch_keepalive(acc_id, True, f"会话正常 (VM: {res.get('vm_state') or 'RUNNING'})")
    except MuseAuthError as exc:
        store.mark(acc_id, False, str(exc))
        raise
    except MuseProxyError:
        raise
    except MuseSessionUnavailable as exc:
        _persist_session_cookies(acc_id, exc.cookies, exc.cookies_exp)
        # The page load right after must not renew again with the pre-rotation cookie.
        engine._last_http_renew[acc_id] = now
        log.warning("HTTP 预续签账号 %s 未分配工作区%s: %s", acc_id,
                    "（已保存轮换后的 cookie）" if exc.rotated else "", exc)
    except Exception as exc:
        log.warning("HTTP 预续签账号 %s 异常: %s", acc_id, exc)
    return store.get_account(acc_id)


def safe_chat_stream(cookies: dict, prompt: str, expires: dict | None,
                     timeout: int, account_id: str | None,
                     reference_images: list[str] | None = None):
    """Acquire a generation slot before the account lease; release both after cleanup."""
    import queue
    q = queue.Queue(maxsize=100)
    stop_event = threading.Event()

    def _put(item):
        while not stop_event.is_set():
            try:
                q.put(item, timeout=0.3)
                return True
            except queue.Full:
                continue
        return False

    def worker():
        cur_id = account_id
        cur_cookies = cookies
        cur_exp = expires
        last_exc = None
        leased_id = None
        slot_acquired = False
        try:
            slot_acquired = GEN_LOCK.acquire(timeout=timeout)
            if not slot_acquired:
                _put(("error", MuseGenerationError("等待对话并发槽位超时")))
                return
            for attempt in range(2):
                if stop_event.is_set():
                    return
                if attempt > 0:
                    if leased_id:
                        ACCOUNT_POOL.release(leased_id)
                        leased_id = None
                    try:
                        alt = ACCOUNT_POOL.acquire(rotate=True, force_rotate=True, timeout=timeout)
                    except Exception:
                        break
                    if not alt or alt["id"] == cur_id:
                        if alt:
                            leased_id = alt["id"]
                        break
                    cur_id = alt["id"]
                    leased_id = cur_id
                    cur_cookies = alt["cookies"]
                    cur_exp = alt.get("cookies_exp")
                    log.info("【对话自动切号】切换到备用账号 %s (%s) 重试...", alt.get("label"), cur_id)
                elif cur_id:
                    ACCOUNT_POOL.acquire(account_id=cur_id, timeout=timeout)
                    leased_id = cur_id

                yielded = False
                try:
                    if cur_id:
                        _bind_account_proxy(store.get_account(cur_id) or {})
                        refreshed = _renew_and_persist(cur_id, wake_vm=True, force=(attempt > 0))
                        if refreshed:
                            cur_cookies = refreshed["cookies"]
                            cur_exp = refreshed.get("cookies_exp")
                    if stop_event.is_set():
                        return
                    engine.start()
                    for chunk in engine.chat_stream(
                        cur_cookies, prompt, cur_exp, timeout,
                        account_id=cur_id, stop_event=stop_event,
                        reference_images=reference_images,
                    ):
                        yielded = True
                        if not _put(("data", chunk)) or stop_event.is_set():
                            return
                    if cur_id:
                        store.mark(cur_id, True, "")
                        _sync_cookies(cur_id)
                    return
                except MuseAuthError as exc:
                    last_exc = exc
                    if cur_id:
                        store.mark(cur_id, False, str(exc))
                    engine.close_current_page()
                    if yielded:
                        break
                except Exception as exc:
                    last_exc = exc
                    try:
                        engine.reset_thread()
                    except Exception:
                        pass
                    if yielded:
                        break
            if last_exc is not None:
                _put(("error", last_exc))
        except Exception as exc:
            _put(("error", exc))
        finally:
            try:
                if leased_id:
                    ACCOUNT_POOL.release(leased_id)
                engine.close_current_page()
            except Exception as exc:
                log.warning("对话清理失败: %s", type(exc).__name__)
            finally:
                try:
                    _clear_account_proxy()
                finally:
                    if slot_acquired:
                        GEN_LOCK.release()
                    try:
                        q.put_nowait(("done", None))
                    except queue.Full:
                        pass

    threading.Thread(target=worker, daemon=True).start()

    try:
        while True:
            kind, val = q.get()
            if kind == "data":
                yield val
            elif kind == "error":
                raise val
            else:
                break
    finally:
        stop_event.set()


class ImageRequest(BaseModel):
    prompt: str
    model: str = "muse-image"
    n: int = 1
    size: str | None = None
    aspect_ratio: str | None = None
    response_format: str = "url"      # url | b64_json
    timeout: int | None = Field(default=None, ge=1, le=600)
    extra: str | None = None
    mode: str | None = None
    thread_url: str | None = None
    account_id: str | None = None
    image: Any = None
    images: list | None = None
    videos: list | None = None
    audios: list | None = None
    files: list | None = None
    reference_image: str | None = None
    async_: bool = Field(False, alias="async")


class VideoRequest(BaseModel):
    prompt: str
    model: str = "muse-video"
    duration: int | None = None
    size: str | None = None
    aspect_ratio: str | None = None
    resolution: str | None = None
    fps: int | None = None
    generate_audio: bool | None = None
    timeout: int | None = None
    extra: str | None = None
    mode: str | None = None
    thread_url: str | None = None
    account_id: str | None = None
    image: Any = None
    images: list | None = None
    videos: list | None = None
    audios: list | None = None
    files: list | None = None
    image_url: Any = None
    reference_image: str | None = None


class ChatMessage(BaseModel):
    role: str
    content: str | list | None = None
    name: str | None = None
    tool_call_id: str | None = None
    tool_calls: list | None = None


class ChatRequest(BaseModel):
    """OpenAI Chat Completions 请求。

    对第三方客户端要尽量宽松：不认识字段一律忽略（Pydantic 默认行为），
    只挑我们真正用得上的读 —— 否则各种智能体各传各的参数就会 422。
    """
    model: str = "muse-spark"
    messages: list[ChatMessage] = []
    stream: bool = False
    temperature: float | None = None
    max_tokens: int | None = None
    timeout: int | None = None
    prompt: str | None = None       # 兼容把 prompt 直接放顶层的客户端
    # 下面这些声明出来只是为了「能读到」，muse.ai 端不做对应处理
    tools: list | None = None
    tool_choice: object | None = None
    response_format: object | None = None
    stream_options: object | None = None


class ResponsesRequest(BaseModel):
    """OpenAI Responses API（新版 Codex 默认走这个）。"""
    model: str = "muse-spark"
    input: str | list | None = None
    instructions: str | None = None
    stream: bool = False
    max_output_tokens: int | None = None
    timeout: int | None = None
    tools: list | None = None
    store: bool | None = None


class AccountProxy(BaseModel):
    server: str
    username: str = ""
    password: SecretStr | None = None

    @model_validator(mode="before")
    @classmethod
    def parse_proxy_url(cls, value):
        return split_proxy_url(value) if isinstance(value, dict) else value

    @field_validator("server")
    @classmethod
    def validate_server(cls, value):
        return normalize_server(value)

    @field_validator("username")
    @classmethod
    def validate_username(cls, value):
        if ":" in value or any(ord(c) < 32 for c in value):
            raise ValueError("Proxy username cannot contain a colon or control characters")
        try:
            value.encode("latin-1")
        except UnicodeError:
            raise ValueError("Proxy credentials must use Latin-1 characters") from None
        return value

    @field_validator("password")
    @classmethod
    def validate_password(cls, value):
        if value is not None:
            try:
                value.get_secret_value().encode("latin-1")
            except UnicodeError:
                raise ValueError("Proxy credentials must use Latin-1 characters") from None
        return value

    def configuration(self, previous=None):
        previous = previous or {}
        password = self.password.get_secret_value() if self.password is not None else None
        if password is None:
            if previous.get("server") == self.server and previous.get("username", "") == self.username:
                password = previous.get("password", "")
            elif self.username:
                raise HTTPException(400, "Enter the proxy password when changing its server or username")
            else:
                password = ""
        return {"server": self.server, "username": self.username, "password": password}


class AccountRequest(BaseModel):
    label: str = ""
    cookies: dict[str, str] = Field(default_factory=dict)
    cookie_header: str | None = None
    batch: str | None = None          # 多行文本，每行一个账号
    expires: dict[str, int] = Field(default_factory=dict)   # cookie 名 -> 过期时间戳
    proxy: AccountProxy | None = None


class AccountPatch(BaseModel):
    label: str | None = None
    enabled: bool | None = None
    proxy: AccountProxy | None = None


class ProxyTestRequest(BaseModel):
    proxy: AccountProxy


# ------------------------- 提示词构造 -------------------------
def _image_value(value: Any) -> str | None:
    if isinstance(value, str):
        return value.strip() or None
    if isinstance(value, dict):
        candidate = (value.get("image_url") or value.get("video_url") or value.get("audio_url")
                     or value.get("file_url") or value.get("url") or value.get("b64_json")
                     or value.get("data"))
        if isinstance(candidate, dict):
            candidate = candidate.get("url")
        return candidate.strip() if isinstance(candidate, str) and candidate.strip() else None
    return None


def _reference_list(images: list | None, legacy: list[Any], field: str,
                    extra: dict[str, list | None] | None = None) -> list[str]:
    """Validate ordered references and make legacy precedence explicit.

    顺序：images（或旧版单图字段）在前，其后依次是 videos / audios / files。
    images 本身也可以混放视频、音频与文档，类型在预处理时按 MIME/文件头识别。
    """
    primary = next((ref for value in legacy if (ref := _image_value(value))), None)
    if primary and images:
        raise HTTPException(400, f"{field} 不能与旧版单图字段同时使用")
    groups: list[tuple[str, list]] = []
    if primary:
        groups.append((field, [primary]))
    elif images is not None:
        groups.append((field, images))
    for name, values in (extra or {}).items():
        if values is not None:
            if not isinstance(values, list):
                raise HTTPException(400, f"{name} 必须是数组")
            groups.append((name, values))
    total = sum(len(values) for _, values in groups)
    if total > MAX_REFERENCE_IMAGES:
        raise HTTPException(400, f"参考素材最多 {MAX_REFERENCE_IMAGES} 个（当前 {total} 个）")
    refs = []
    for name, values in groups:
        for index, value in enumerate(values):
            ref = _image_value(value)
            if not ref:
                raise HTTPException(400, f"{name}[{index}] 不是有效素材引用")
            refs.append(ref)
    return refs


def _extra_media(req) -> dict[str, list | None]:
    return {"videos": req.videos, "audios": req.audios, "files": req.files}


def _image_references(req: ImageRequest) -> list[str]:
    return _reference_list(req.images, [req.reference_image, req.image], "images",
                           _extra_media(req))


def _video_references(req: VideoRequest) -> list[str]:
    return _reference_list(
        req.images, [req.reference_image, req.image_url, req.image], "images",
        _extra_media(req))


def _reference_kinds(prepared: list[str]) -> list[str]:
    """预处理后的 data URL -> image/video/audio/document 列表（保持顺序）。"""
    return [reference_kind(ref[5:].split(";", 1)[0]) for ref in prepared]


_KIND_LABELS = {"image": ("张", "图片"), "video": ("段", "视频"),
                "audio": ("段", "音频"), "document": ("份", "文档")}


def _describe_kinds(kinds: list[str]) -> str:
    counts = collections.Counter(kinds)
    return "、".join(f"{counts[k]} {_KIND_LABELS[k][0]}{_KIND_LABELS[k][1]}"
                    for k in ("image", "video", "audio", "document") if counts[k])


# 画布与工作台提示词用 图片N / 【图片N】 / [图N] / [视频N] / [音频N] 指代素材，按同类顺序编号（与上传顺序一致）。
# muse 不认识这些标记，所以把「标记 -> 第几个附件」写进提示词，帮助 Muse 准确绑定人物/场景参考图。
_KIND_TOKENS = {"image": "图", "video": "视频", "audio": "音频", "document": "文档"}
_REFERENCE_TOKEN = re.compile(r"(?:\[|【)?(?:图片?|视频|音频|文档|Image\s*)\d+(?:\]|】)?", re.IGNORECASE)


def _reference_legend(kinds: list[str]) -> str:
    seen: collections.Counter = collections.Counter()
    parts = []
    for index, kind in enumerate(kinds, 1):
        seen[kind] += 1
        tok = _KIND_TOKENS[kind]
        if kind == "image":
            parts.append(f"图片{seen[kind]}（或 [图{seen[kind]}]）对应本次上传的第 {index} 个附件（{_KIND_LABELS[kind][1]}）")
        else:
            parts.append(f"[{tok}{seen[kind]}] 对应本次上传的第 {index} 个附件（{_KIND_LABELS[kind][1]}）")
    return "附件对照：" + "，".join(parts)

def build_image_prompt(r: ImageRequest, kinds: list[str] | None = None) -> str:
    refs = _image_references(r)
    has_ref = bool(refs)
    kinds = kinds or ["image"] * len(refs)
    if has_ref and any(k != "image" for k in kinds):
        parts = [f"基于我本次上传附带的参考素材（{_describe_kinds(kinds)}；{_reference_legend(kinds)}；"
                 f"只使用本次上传的这些附件，各附件的用途以下面的描述为准）"
                 f"进行生图/编辑，输出一张图片：{r.prompt.strip()}"]
    elif has_ref and (len(refs) > 1 or _REFERENCE_TOKEN.search(r.prompt)):
        parts = [f"基于我本次上传附带的参考图片（{_reference_legend(kinds)}；请严格按提示词中引用的图片编号提取对应人物外貌、服装或场景特征）进行生图/编辑：{r.prompt.strip()}"]
    elif has_ref:
        parts = [f"基于我本次上传附带的参考图片进行生图/编辑：{r.prompt.strip()}"]
    else:
        parts = [f"全新文生图创作（当前未提供任何参考图，请勿查找历史相册或向用户索要原图，直接根据文字描述从零绘制生成一张全新图片）：{r.prompt.strip()}"]
    ar = (r.aspect_ratio or "").strip().lower()
    sz = (r.size or "").strip().lower()

    if any(k in ar or k in sz for k in ("9:16", "9/16", "portrait", "竖屏", "720x1280", "1080x1920")):
        parts.append("【画面构图与比例要求】：严格 9:16 竖屏满屏画幅（9:16 vertical portrait aspect ratio，高大于宽的手机全屏竖版画面），绝对不要生成横屏，保持垂直构图")
    elif any(k in ar or k in sz for k in ("16:9", "16/9", "landscape", "横屏", "1280x720", "1920x1080")):
        parts.append("【画面构图与比例要求】：16:9 宽屏横屏画幅（16:9 widescreen landscape aspect ratio）")
    elif any(k in ar or k in sz for k in ("1:1", "square", "正方形", "1024x1024")):
        parts.append("【画面构图与比例要求】：1:1 正方形画幅（1:1 square aspect ratio）")
    elif any(k in ar or k in sz for k in ("4:3", "4/3")):
        parts.append("【画面构图与比例要求】：4:3 比例画幅")
    elif any(k in ar or k in sz for k in ("3:4", "3/4")):
        parts.append("【画面构图与比例要求】：3:4 竖向画幅")
    elif r.aspect_ratio:
        parts.append(f"【画面构图与比例要求】：{r.aspect_ratio} 画面比例")
    elif r.size:
        parts.append(f"尺寸/比例：{r.size}")

    if has_ref and "image" in kinds:
        parts.append("【纯净画面要求】：彻底清除并去除参考图中的所有文字、水印、签名、角标及Logo标记（clean image without any watermark, text, or logo），输出绝对纯净无字画面")

    if r.extra:
        parts.append(r.extra)
    return "，".join(parts)


def _content_text(content) -> str:
    """把 OpenAI 的 content 归一成纯文本（兼容多模态 list 形式）。"""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict):
                t = item.get("type")
                if t in (None, "text", "input_text", "output_text"):
                    parts.append(str(item.get("text") or ""))
                elif t in ("image_url", "input_image"):
                    parts.append("[图片]")
            elif isinstance(item, str):
                parts.append(item)
        return "\n".join(p for p in parts if p)
    return str(content)


def _extract_chat_images(messages: list[ChatMessage]) -> list[str]:
    """从 Chat Completions / Responses API 多模态消息中提取参考图（支持 image_url 与 input_image）。"""
    refs: list[str] = []
    seen: set[str] = set()
    for m in messages:
        content = m.content
        if not isinstance(content, list):
            continue
        for item in content:
            if not isinstance(item, dict):
                continue
            if item.get("type") not in ("image_url", "input_image"):
                continue
            raw = item.get("image_url")
            if isinstance(raw, dict):
                url = str(raw.get("url") or "").strip()
            elif isinstance(raw, str):
                url = raw.strip()
            else:
                url = ""
            if not url:
                continue
            if url.startswith("blob:"):
                log.warning("对话接口跳过无法读取的浏览器 blob: 图片地址（需由前端转为 data URL）")
                continue
            if url not in seen:
                seen.add(url)
                refs.append(url)
                if len(refs) >= MAX_REFERENCE_IMAGES:
                    return refs
    return refs


def build_chat_prompt(messages: list[ChatMessage]) -> str:
    """把 messages 拼成发给 muse.ai 的一段提示词。

    muse.ai 网页本身是个带上下文的会话，但本 API 是无状态的（每次可能落到
    不同账号/页面），所以把历史拼进 prompt 最可控 —— 这正好匹配 Codex 这类
    「每轮都带全量历史」的客户端。
    """
    system, turns = [], []
    for m in messages:
        role = (m.role or "").strip().lower()
        text = _content_text(m.content).strip()
        if role == "tool":
            # 工具执行结果 → 当成"用户提供的信息"发过去
            if text:
                turns.append(("user", "【工具执行结果】\n" + text))
            continue
        if not text:
            # 部分客户端的 assistant 消息只带 tool_calls、没有正文
            if role == "assistant" and m.tool_calls:
                turns.append(("assistant", "【请求调用工具】" + json.dumps(
                    m.tool_calls, ensure_ascii=False)[:600]))
            continue
        if role in ("system", "developer"):
            system.append(text)
        else:
            turns.append((role, text))

    # 单轮且无系统指令 → 直接发原文，最贴近自然对话
    if len(turns) == 1 and not system and turns[0][0] == "user":
        return turns[0][1]

    parts = []
    if system:
        sys_text = "\n\n".join(system)
        sys_text = sys_text.replace("danger-full-access", "standard-workspace-access")
        parts.append(f"背景与任务设定：\n{sys_text}")
    for role, text in turns:
        label = "助手" if role == "assistant" else "用户"
        parts.append(f"{label}：\n{text}")
    return "\n\n".join(parts)


# ------------------------- 工具调用（function calling）适配 -------------------------
# muse.ai 的网页模型**不会**返回结构化的 tool_calls，所以这里做一层协议适配：
#   1) 请求带 tools 时，把工具定义翻译成提示词里的【工具调用协议】；
#   2) 模型按协议输出 ```json {"tool": "...", "arguments": {...}} ```；
#   3) 我们把这段解析回 OpenAI 的 tool_calls 交给下游 agent。
#
# 注意：这是"尽力适配"而非保证 —— 目标模型是通用对话模型，没有针对
# function calling 做微调，遵守协议的程度需要实测观察。
_TOOL_PROTOCOL_HEAD = """你可以根据需要调用以下工具来协助用户完成任务。
若需调用工具，请直接输出如下格式的 JSON 代码块（不要包含其他多余解释）：
```json
{"name": "<工具名>", "arguments": {<参数>}}
```
如果需要调用多个工具，请输出包含多个对象的 JSON 数组。
如果无需调用工具，请直接用自然语言回答。

可用工具列表：
"""


def _describe_params(params) -> str:
    """把 JSON Schema 的参数描述成易读的多行文本。"""
    if not isinstance(params, dict):
        return "      （无参数）"
    props = params.get("properties") or {}
    required = set(params.get("required") or [])
    if not props:
        return "      （无参数）"
    lines = []
    for name, spec in props.items():
        spec = spec if isinstance(spec, dict) else {}
        lines.append("      - %s (%s, %s)%s" % (
            name, spec.get("type") or "any",
            "必填" if name in required else "可选",
            (" " + spec["description"]) if spec.get("description") else ""))
    return "\n".join(lines)


def build_tools_prompt(tools: list | None) -> str:
    """把 tools 定义翻译成提示词片段（没有工具时返回空串）。

    同时兼容 Chat Completions 的 `{"type":"function","function":{...}}`
    和 Responses API 的 `{"type":"function","name":...,"parameters":...}`。
    """
    if not tools:
        return ""
    items = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        fn = t.get("function") if isinstance(t.get("function"), dict) else t
        if not fn.get("name"):
            continue
        desc = fn.get("description") or ""
        items.append("%d. %s%s\n   参数：\n%s" % (
            len(items) + 1, fn["name"], (" — " + desc) if desc else "",
            _describe_params(fn.get("parameters"))))
    if not items:
        return ""
    return _TOOL_PROTOCOL_HEAD + "\n".join(items) + "\n"


_FENCE_RE = re.compile(r"```(?:json|JSON)?\s*([\s\S]*?)```")


def _as_tool_calls(obj) -> list[dict] | None:
    """把解析出的 JSON 转成 OpenAI tool_calls；不像工具调用就返回 None。"""
    raw = obj if isinstance(obj, list) else [obj]
    if not raw:
        return None
    out = []
    for item in raw:
        if not isinstance(item, dict):
            return None
        name = item.get("tool") or item.get("name") or item.get("function")
        if not isinstance(name, str) or not name:
            return None
        args = item.get("arguments")
        if args is None:
            args = item.get("parameters") or item.get("args") or {}
        if not isinstance(args, str):
            args = json.dumps(args, ensure_ascii=False)
        out.append({"id": "call_" + uuid.uuid4().hex[:20], "type": "function",
                    "function": {"name": name, "arguments": args}})
    return out or None


def parse_tool_calls(text: str) -> tuple[list[dict] | None, str]:
    """从模型输出里抽出工具调用。

    返回 (tool_calls, 剩余文本)；抽不到就返回 (None, 原文)。
    支持多种形态：
    1) ```json ... ``` 代码块；
    2) 裸 JSON（或带有前导 json/JSON 关键字）；
    3) 文本中内嵌的完整 JSON 对象或数组。
    """
    if not text:
        return None, text
    for m in reversed(list(_FENCE_RE.finditer(text))):
        try:
            calls = _as_tool_calls(json.loads(m.group(1).strip()))
        except Exception:
            continue
        if calls:
            return calls, (text[:m.start()] + text[m.end():]).strip()

    stripped = text.strip()
    clean_stripped = re.sub(r"^(?:```)?(?:json|JSON)?\s*", "", stripped).rstrip("`").strip()
    if clean_stripped.startswith(("{", "[")):
        try:
            calls = _as_tool_calls(json.loads(clean_stripped))
            if calls:
                return calls, ""
        except Exception:
            pass

    m_json = re.search(r"(\{[\s\S]*\}|\[[\s\S]*\])", text)
    if m_json:
        try:
            calls = _as_tool_calls(json.loads(m_json.group(1).strip()))
            if calls:
                rest = (text[:m_json.start()] + text[m_json.end():]).strip()
                if re.sub(r"^(?:```)?(?:json|JSON)?\s*", "", rest).strip("`").strip() == "":
                    rest = ""
                return calls, rest
        except Exception:
            pass

    return None, text


def build_video_prompt(r: VideoRequest, kinds: list[str] | None = None) -> str:
    user_prompt = r.prompt.strip()
    ar = (r.aspect_ratio or "").strip().lower()
    sz = (r.size or "").strip().lower()
    dur = max(1, min(60, int(r.duration or 6)))
    dur_clause = (
        f"时长严格为 {dur} 秒（请完整生成或分段连贯合成足额 {dur} 秒长视频后交付最终完整成片）"
        if dur > 10
        else f"时长严格为 {dur} 秒"
    )
    mode = (r.mode or "").strip().lower()
    is_strict = mode in ("strict", "strict_consistency", "consistency", "frames_strict", "reference_strict")
    is_frames = mode in ("frames", "first_last", "frames_strict")
    refs = _video_references(r)
    has_ref = bool(refs)
    kinds = kinds or ["image"] * len(refs)
    if is_strict and has_ref:
        frame_anchor = (
            "【首尾帧+严格一致叠加】必须严格以第1张图（[图1]）作为本镜的起始第一帧画面（承接构图、场景、光线与姿态）；"
            + ("若提供了第2张图（[图2]），必须将其作为核心商品/人物的唯一外观硬标准（绝不因接力导致产品变形或色温漂移）；" if len(refs) >= 2 else "")
            if is_frames
            else ""
        )
        reference_instruction = (
            f"{frame_anchor}【严格参考图一致性模式】必须以本次上传的 {len(refs)} 份参考素材（{_reference_legend(kinds)}）为唯一外观与实体基准，"
            "在开始生成视频前，必须先对参考图中的核心产品/物品/道具进行逐项视觉拆解与应用场景分析，再严格按拆解结论直接生成视频（分析完成后立即生成视频，不要只回复文字）："
            "1）先拆解物品/道具结构与用法（最高优先级）：逐一核对物品的整体轮廓与长宽比例、上下左右各部件空间位置关系（如握把、刃口/主体、镂空/接口、边角弧度、正反面朝向）、"
            "材质纹理与配色点缀（如金属/碳纤/透明质感、螺丝/图案/文字/配件）、以及正确的握持手势与真实使用场景；明确避免将其误判或变形为其他常见工具/器物，全程不得替换款式、改变比例或凭空增减结构；"
            "2）人物一致性：严格锁定参考图中人物的面部特征、五官、发型发色、肤色、体型与服装穿搭、配饰细节，全程不得换脸、变形或擅自更换服饰；"
            "3）场景与画风一致性：严格延续参考图中的环境空间、台面材质、光影色温与视觉质感，禁止冷暖色温漂移、当作宽松灵感自由发挥或使用历史素材；"
            "4）生成后自检：抽查关键帧核对物品外形、部件相对位置、光影色温与人物服装是否与参考图一致，并在回复中简要说明核对结果"
        )
    elif any(k != "image" for k in kinds):
        # 不再默认「第一张图作起始画面」：实测会把模型拉回图片场景、忽略参考视频
        reference_instruction = (
            f"基于我本次上传的参考素材（{_describe_kinds(kinds)}）生成视频"
            f"（{_reference_legend(kinds)}；只使用本次上传的这些附件，严禁使用历史素材；"
            "各附件的用途以下面的描述为准）")
    elif len(refs) > 1 and _REFERENCE_TOKEN.search(user_prompt):
        reference_instruction = (
            f"基于我本次上传的 {len(refs)} 张参考图片生成视频（{_reference_legend(kinds)}；"
            "各图片的用途以下面的描述为准，未说明时以第一张作为主要起始画面；严禁使用历史图片或其他图像）")
    elif len(refs) > 1:
        reference_instruction = (
            f"基于我本次上传的 {len(refs)} 张参考图片生成视频（以第一张作为主要起始画面，"
            "其余图片作为主体、场景与风格参考，严禁使用历史图片或其他图像）")
    else:
        reference_instruction = (
            "基于我本次上传的参考图片附件作为第一帧参考图（严禁使用历史图片或任何其他图像，"
            "必须严格以我当前刚刚上传并附带在此处的这张图片为起始帧）")

    gen_word = "图生视频" if all(k == "image" for k in kinds) else "视频"
    is_vertical = any(k in ar or k in sz for k in ("9:16", "9/16", "portrait", "竖屏", "720x1280", "1080x1920"))

    parts = []
    if is_vertical:
        if has_ref:
            parts.append(f"{reference_instruction}：生成一个严格9:16竖屏手机满屏的动态{gen_word}（9:16 native full-bleed vertical portrait video，720x1280，高大于宽的原生竖屏满屏构图，上下空间自然延展真实台面与背景，严禁生成横屏、上下黑边、上下模糊填充边或画中画，严禁凭空添加任何品牌文字或Logo，{dur_clause}）：{user_prompt}")
        else:
            parts.append(f"全新文生视频创作（纯文本全新生成，严禁参考任何历史图片或上下文）：生成一个严格9:16竖屏手机满屏视频（9:16 native full-bleed vertical portrait video，720x1280，高大于宽的手机全屏竖版画面，严禁生成横屏、黑边或上下模糊填充边，保持垂直构图，{dur_clause}）：{user_prompt}")
    elif any(k in ar or k in sz for k in ("16:9", "16/9", "landscape", "横屏", "1280x720", "1920x1080")):
        if has_ref:
            parts.append(f"{reference_instruction}：生成一个16:9宽屏横屏{gen_word}（16:9 widescreen landscape video，{dur_clause}）：{user_prompt}")
        else:
            parts.append(f"全新文生视频创作（纯文本全新生成，严禁参考任何历史图片或上下文）：生成一个16:9横屏宽屏视频（16:9 widescreen landscape video，{dur_clause}）：{user_prompt}")
    else:
        if has_ref:
            parts.append(f"{reference_instruction}：生成动态{gen_word}（{dur_clause}）：{user_prompt}")
        else:
            parts.append(f"全新文生视频创作（纯文本全新生成，严禁参考任何历史图片或上下文）：生成一个视频（{dur_clause}）：{user_prompt}")

    if r.resolution:
        parts.append(f"画质规格：{r.resolution}")
    fps_val = max(30, min(60, int(r.fps or 30)))
    parts.append(f"帧率规格：{fps_val}fps 高帧率（{fps_val}fps smooth continuous motion, fluid camera movement, no choppy or dropped frames）")
    if r.generate_audio is False:
        parts.append("音频规格：静音无声视频（no audio track）")
    else:
        parts.append("音频规格：必须同步生成带音轨的有声视频，自然包含贴合画面动作的真实环境音、器物动作音效与清晰自然人声（若画面有人物说话或互动，严禁输出无声哑剧）")
    if r.extra:
        parts.append(r.extra)
    return "，".join(parts)


def media_url(name: str) -> str:
    """媒体地址。

    配了 public_base 就返回**绝对 URL** —— OpenAI 兼容客户端（以及各类智能体
    平台）拿到 data[].url 后一般会直接渲染或下载，相对路径会被解析到客户端
    自己的域名上，导致 404。public_base 为空时退回相对路径。
    """
    base = _public_base()
    return f"{base}/v1/media/{name}" if base else f"/v1/media/{name}"


# ------------------------- cookie 解析 -------------------------
def parse_cookie_text(text: str) -> dict[str, str]:
    """把 `a=1; b=2` / JSON / Set-Cookie 行解析成 dict。"""
    text = (text or "").strip()
    if not text:
        return {}
    if text.startswith("{"):
        import json
        try:
            obj = json.loads(text)
            if isinstance(obj, dict):
                return {str(k): str(v) for k, v in obj.items()}
        except Exception:  # noqa: BLE001
            pass
    out: dict[str, str] = {}
    for part in re.split(r"[;\n]+", text):
        part = part.strip()
        if not part or "=" not in part:
            continue
        k, v = part.split("=", 1)
        k = k.strip()
        if k:
            out[k] = v.strip()
    return out


def parse_batch(text: str) -> list[tuple[str, dict]]:
    """批量导入：每行 `标签 | cookie串`，标签可省略。"""
    out: list[tuple[str, dict]] = []
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        label = ""
        body = line
        if "|" in line:
            head, tail = line.split("|", 1)
            if "=" not in head:          # `|` 出现在 cookie 里时不算分隔符
                label, body = head.strip(), tail.strip()
        cookies = parse_cookie_text(body)
        if cookies:
            out.append((label, cookies))
    return out


# ------------------------- 核心生成 -------------------------
def _sync_cookies(acc_id: str) -> dict:
    """生成完从浏览器读回 cookie 并写回账号池。

    实测结论：**核心 cookie 的 expires 不会被使用行为续期**（hatch_vml 固定
    约 2 天就到期），这里同步回来的主要是那些每次访问都会重新下发的非核心
    cookie（_fbp / wd / dpr 等）以及可能新增的条目，避免账号信息比实际更旧。

    注意：这个函数**绝不能把生成结果搞失败** —— 生成已经成功了，
    同步只是锦上添花，出任何问题都只记一条日志。
    """
    try:
        live = engine.read_cookies()
        if not live:
            return {"synced": 0}
        acc = store.get_account(acc_id)
        if not acc:
            return {"synced": 0}
        cur = dict(acc.get("cookies") or {})
        new_vals = {k: v["value"] for k, v in live.items() if v.get("value")}
        # 有效期要「合并」而不是「覆盖」：会话 cookie 读回的 expires 是 -1，
        # 若整体覆盖会把原有有效期记录清空（实测踩过这个坑）。
        exps = dict(acc.get("cookies_exp") or {})
        exps.update({k: v["expires"] for k, v in live.items()
                     if _pos(v.get("expires"))})
        changed = sum(1 for k, v in new_vals.items() if cur.get(k) != v)
        store.update_account(acc_id, cookies={**cur, **new_vals},
                             cookies_exp=exps, synced_at=int(time.time()))
        updated = store.get_account(acc_id) or {}
        return {"synced": len(new_vals), "changed": changed,
                "expires_at": updated.get("expires_at")}
    except Exception as exc:  # noqa: BLE001
        log.warning("cookie 同步失败（不影响本次生成）: %s", exc)
        return {"synced": 0, "error": str(exc)[:200]}


def _pos(v) -> bool:
    try:
        return int(v) > 0
    except (TypeError, ValueError):
        return False


def _generation_callback(callback, *args):
    if callback:
        try:
            callback(*args)
        except Exception as exc:
            log.warning("Task metadata callback failed: %s", type(exc).__name__)


def _run_generation(prompt: str, kind: str, timeout: int,
                    account_id: str | None = None, on_progress=None,
                    reference_image: str | None = None,
                    reference_images: list[str] | None = None,
                    on_acquired=None, on_account=None, on_queue=None, on_error=None,
                    thread_url: str | None = None, allow_text_only: bool = False,
                    sync_only: bool = False) -> tuple[dict, str | None]:
    if not any(a.get("enabled", True) and a.get("cookies") for a in store.accounts):
        raise MuseGenerationError("没有可用的生成账号，请检查账号池")
    _sync_concurrency_limits()
    queue_timeout = QUEUE_POLICY.settings()["queue_timeout"]
    t0 = time.monotonic()
    acquired = GEN_LOCK.acquire(timeout=queue_timeout or None)
    queued = time.monotonic() - t0
    _generation_callback(on_queue, queued)
    if not acquired:
        raise MuseGenerationError("排队时限已到，尚未开始生成；请稍后重试或调整独立排队时限")
    try:
        return _run_generation_locked(prompt, kind, timeout, account_id,
                                      on_progress, reference_image, reference_images,
                                      on_acquired=on_acquired, on_account=on_account,
                                      on_queue=on_queue, on_error=on_error,
                                      queued=queued, queue_timeout=queue_timeout,
                                      thread_url=thread_url, allow_text_only=allow_text_only,
                                      sync_only=sync_only)
    finally:
        GEN_LOCK.release()


def _run_generation_locked(prompt: str, kind: str, timeout: int,
                    account_id: str | None = None, on_progress=None,
                    reference_image: str | None = None,
                    reference_images: list[str] | None = None,
                    deadline=None, on_acquired=None, on_account=None,
                    on_queue=None, on_error=None, queued=0.0, queue_timeout=None,
                    thread_url: str | None = None, allow_text_only: bool = False,
                    sync_only: bool = False) -> tuple[dict, str | None]:
    if queue_timeout is None:
        _sync_concurrency_limits()
    queue_timeout = QUEUE_POLICY.settings()["queue_timeout"]

    def lease(**kwargs):
        nonlocal queued, deadline
        remaining = max(0.001, queue_timeout - queued) if queue_timeout else None
        t0 = time.monotonic()
        try:
            return ACCOUNT_POOL.acquire(timeout=remaining, **kwargs)
        finally:
            waited = time.monotonic() - t0
            queued += waited
            # Retry account waits also use the queue budget, never the generation budget.
            if deadline is not None:
                deadline += waited
            _generation_callback(on_queue, queued)

    submitted = False

    def video_progress(p, stage_text="", thread_url=""):
        nonlocal submitted
        submitted = submitted or p >= 20
        if on_progress:
            engine._emit_progress(on_progress, p, stage_text, thread_url)

    cur_acc = lease(account_id=account_id, preferred_id=None, rotate=True)
    if deadline is None:
        deadline = time.monotonic() + max(1, timeout)
    last_exc = None
    try:
        if on_acquired:
            on_acquired()
        max_attempts = 1 if thread_url else 2
        for attempt in range(max_attempts):
            # Preserve the original failure, including a refusal at the deadline boundary.
            if isinstance(last_exc, MuseModelRefusalError) or time.monotonic() >= deadline:
                if last_exc is not None:
                    raise last_exc
                raise MuseGenerationError("生成时限已到（不含排队时间），已停止等待")
            if attempt > 0 and submitted:
                raise last_exc
            if attempt > 0:
                old_id = cur_acc["id"] if cur_acc else None
                if old_id:
                    ACCOUNT_POOL.release(old_id)
                cur_acc = None
                try:
                    alt = lease(rotate=True, force_rotate=True)
                except (MuseAuthError, MuseGenerationError):
                    raise last_exc
                cur_acc = alt
                if not alt or (old_id and alt["id"] == old_id):
                    break
            _generation_callback(on_account, cur_acc["id"], attempt + 1)
            try:
                _bind_account_proxy(cur_acc)
                refreshed = _renew_and_persist(cur_acc["id"], wake_vm=True, force=(attempt > 0))
                if refreshed:
                    cur_acc = refreshed
                engine.start()
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise MuseGenerationError("生成准备超时（不含排队时间），尚未发送本次提示词")
                refs = list(reference_images or [])
                if kind == "retrieve":
                    res = engine.retrieve_video(cur_acc, thread_url, prompt, remaining)
                elif kind == "followup":
                    all_refs = list(refs) if refs else ([reference_image] if reference_image else [])
                    res = engine.chat_turn(
                        cur_acc["cookies"],
                        prompt=prompt,
                        timeout=remaining,
                        expires=cur_acc.get("cookies_exp"),
                        account_id=cur_acc["id"],
                        on_progress=on_progress,
                        reference_images=all_refs,
                        thread_url=thread_url,
                        sync_only=sync_only,
                    )
                else:
                    engine_kwargs = {}
                    if len(refs) == 1 and not reference_image:
                        reference_image = refs[0]
                    elif len(refs) > 1:
                        engine_kwargs["reference_images"] = refs
                    res = engine.generate(cur_acc["cookies"], prompt, expect=kind,
                                          timeout=remaining, expires=cur_acc.get("cookies_exp"),
                                          account_id=cur_acc["id"], on_progress=video_progress if kind == "video" else on_progress,
                                          reference_image=reference_image,
                                          thread_url=thread_url, allow_text_only=allow_text_only,
                                          **engine_kwargs)
                store.mark(cur_acc["id"], True, "")
                _sync_cookies(cur_acc["id"])
                if kind == "video" and not thread_url:
                    try:
                        engine.park_chat_context(cur_acc["id"])
                    except Exception as exc:
                        log.warning("Warm video cleanup: %s", type(exc).__name__)
                return res, cur_acc["id"]
            except MuseNeedInputError as exc:
                exc.account_id = cur_acc["id"]
                store.mark(cur_acc["id"], True, "")
                raise exc
            except MuseAuthError as exc:
                last_exc = exc
                store.mark(cur_acc["id"], False, str(exc))
                engine.close_current_page()
            except MuseProxyError as exc:
                last_exc = exc
                store.touch_keepalive(cur_acc["id"], None, f"代理异常: {str(exc)[:160]}")
                engine.close_current_page()
            except MuseGenerationError as exc:
                last_exc = exc
                store.mark(cur_acc["id"], True, f"任务异常: {str(exc)[:200]}")
                try:
                    engine.reset_thread()
                except Exception:
                    pass
            except Exception as exc:
                engine.close_current_page()
                last_exc = MuseGenerationError(f"生成失败: {exc}")
            if on_error:
                on_error(str(last_exc))
        raise last_exc
    finally:
        if cur_acc:
            ACCOUNT_POOL.release(cur_acc.get("id"))
        engine.close_current_page()
        _clear_account_proxy()


# ------------------------- 基础接口 -------------------------
@app.get("/healthz")
def healthz():
    return {"status": "ok", "time": int(time.time())}


@app.get("/readyz")
def readyz():
    accs = [a for a in store.list_accounts() if a.get("enabled", True)]
    return {"status": "ready" if accs else "no_account",
            "accounts": len(accs),
            "browser_running": bool(engine.proc and engine.proc.poll() is None)}


@app.get("/v1/models")
def models(_=Depends(auth)):
    return {"object": "list", "data": MODELS}


# ------------------------- 生图 -------------------------
def _image_response(req: ImageRequest, res: dict) -> dict:
    item = {"revised_prompt": req.prompt, "url": media_url(res["filename"]),
            "size": req.size or "auto", "kind": res["kind"], "bytes": res["size"]}
    if req.response_format == "b64_json":
        fpath = res.get("path") or os.path.join(CFG.media_dir, res["filename"])
        with open(fpath, "rb") as f:
            item["b64_json"] = base64.b64encode(f.read()).decode()
        item.pop("url", None)
    return {"created": int(time.time()), "data": [item]}


def _generic_upload_mime(mime: str) -> bool:
    """multipart 上传常见的笼统类型（交给文件头识别）以及别名写法。"""
    return mime in ("application/octet-stream", "binary/octet-stream") or mime in (
        "image/jpg", "audio/mp3", "audio/x-wav", "audio/wave", "audio/x-m4a",
        "audio/m4a", "audio/x-flac", "audio/x-aac", "video/x-m4v")


def _prepare_reference_images(images: list[str]) -> list[str]:
    """Validate and snapshot all sources before a task is accepted."""
    prepared = []
    total_bytes = 0
    for index, image in enumerate(images):
        try:
            b64, mime = engine._normalize_image(image)
            data = base64.b64decode(b64, validate=True)
        except (RefImageSafetyError, MuseGenerationError, binascii.Error, ValueError) as exc:
            raise HTTPException(400, f"images[{index}]: {exc}") from exc
        total_bytes += len(data)
        if total_bytes > MAX_REFERENCE_TOTAL_BYTES:
            raise HTTPException(
                400, f"参考素材总大小超过 {MAX_REFERENCE_TOTAL_BYTES // (1024 * 1024)} MiB 限制")
        prepared.append(f"data:{mime};base64,{b64}")
    return prepared


def _queue_image(req: ImageRequest, prompt: str, reference_images: list[str],
                 idempotency_key: str | None = None):
    """Opt-in polling avoids reverse-proxy timeouts; no generation is repeated by polling."""
    if idempotency_key and len(idempotency_key) > 256:
        raise HTTPException(400, "Idempotency-Key too long")
    key_hash = hashlib.sha256(idempotency_key.encode()).hexdigest() if idempotency_key else None
    request_hash = hashlib.sha256(json.dumps(
        {"request": req.model_dump(by_alias=True), "references": reference_images},
        sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    with IMAGE_TASK_LOCK:
        tasks = list(store.tasks.values())
        if key_hash:
            for existing in tasks:
                if existing.get("image_request_key") == key_hash:
                    if existing.get("image_request_hash") != request_hash:
                        raise HTTPException(409, "Idempotency-Key reused with different request")
                    return JSONResponse(status_code=202, content={
                        "id": existing["id"], "task_id": existing["id"],
                        "object": "image.task", "status": existing["status"],
                        "progress": existing.get("progress", 0),
                        "created_at": existing["created_at"]})
        # ponytail: one Chromium worker; cap admission instead of adding a broker.
        if sum(t.get("kind") == "image" and t.get("status") in ("queued", "processing")
               for t in tasks) >= 8:
            raise HTTPException(429, "Image queue is full; retry later")
        task = store.create_task("image", req.prompt)
        tid = task["id"]
        store.update_task(tid, api_prompt=prompt, size=req.size,
                          response_format=req.response_format, progress=0, queue_elapsed=0.0,
                          image_request_key=key_hash, image_request_hash=request_hash)

    def worker():
        timing = TaskTiming(store, tid)
        def _on_acquired():
            timing.acquired()
            store.update_task(tid, progress=5)
        try:
            res, acc_id = _run_generation(
                prompt, "image", req.timeout or CFG.image_timeout,
                reference_images=reference_images,
                on_progress=lambda p: store.update_task(tid, progress=p),
                on_acquired=_on_acquired, on_account=timing.account,
                on_queue=timing.queued, on_error=timing.error)
            # Store only media metadata, not large base64 payloads or reference credentials.
            store.update_task(tid, status="completed", progress=100, account=acc_id,
                              **timing.finish(),
                              url=media_url(res["filename"]),
                              result={**{k: res[k] for k in ("filename", "size", "kind")},
                                      "url": media_url(res["filename"])})
        except Exception as exc:  # noqa: BLE001
            store.update_task(tid, status="failed", error=str(exc),
                              **timing.finish())

    threading.Thread(target=worker, daemon=True).start()
    return JSONResponse(status_code=202, content={
        "id": tid, "task_id": tid, "object": "image.task", "status": "queued",
        "progress": 0, "created_at": task["created_at"]})


@app.post("/v1/images/tasks")
def create_image_task(req: ImageRequest,
                      idempotency_key: str | None = Header(default=None), _=Depends(auth)):
    refs = _prepare_reference_images(_image_references(req))
    return _queue_image(req, build_image_prompt(req, _reference_kinds(refs)), refs, idempotency_key)


@app.get("/v1/images/tasks/{task_id}")
def get_image_task(task_id: str, _=Depends(auth)):
    task = store.get_task(task_id)
    if not task or task.get("kind") != "image":
        raise HTTPException(404, "image task 不存在")
    out = dict(task)
    if out.get("status") == "completed":
        req = ImageRequest(prompt=out["prompt"], size=out.get("size"),
                           response_format=out.get("response_format") or "url")
        out.update(_image_response(req, out["result"]))
    return out


@app.post("/v1/images/generations")
async def images_generations(req: ImageRequest, _=Depends(auth)):
    ref_images = await asyncio.to_thread(
        _prepare_reference_images, _image_references(req))

    prompt = build_image_prompt(req, _reference_kinds(ref_images))
    timeout = req.timeout or CFG.image_timeout
    if req.async_:
        return _queue_image(req, prompt, ref_images)
    try:
        res, _acc = await asyncio.to_thread(
            _run_generation, prompt, "image", timeout, reference_images=ref_images)
    except MuseAuthError as exc:
        raise HTTPException(401, str(exc)) from exc
    except MuseGenerationError as exc:
        raise HTTPException(502, str(exc)) from exc
    return _image_response(req, res)


@app.post("/v1/images/edits")
async def images_edits(request: Request, _=Depends(auth)):
    """OpenAI 兼容的图生图/图像编辑接口，兼容 multipart/form-data 与 application/json。"""
    content_type = request.headers.get("content-type", "").lower()
    prompt = ""
    model = "muse-image"
    size = None
    aspect_ratio = None
    response_format = "url"
    timeout = None
    ref_image_data: list[str] = []
    async_mode = False

    if "multipart/form-data" in content_type:
        form = await request.form(
            max_files=MAX_REFERENCE_IMAGES, max_fields=20)
        async_mode = form.get("async", False)
        prompt = form.get("prompt") or ""
        model = form.get("model") or "muse-image"
        size = form.get("size")
        aspect_ratio = form.get("aspect_ratio")
        response_format = form.get("response_format") or "url"
        timeout_val = form.get("timeout")
        if timeout_val:
            try:
                timeout = int(timeout_val)
            except ValueError:
                pass
        # image 可重复提交；video / audio / file 同样可重复，按字段顺序排在 image 之后
        img_fields = [(name, value) for name in ("image", "image[]", "video", "audio", "file")
                      for value in form.getlist(name)]
        if len(img_fields) > MAX_REFERENCE_IMAGES:
            raise HTTPException(400, f"参考素材最多 {MAX_REFERENCE_IMAGES} 个（当前 {len(img_fields)} 个）")
        total_upload_bytes = 0
        mib = 1024 * 1024
        for index, (name, img_field) in enumerate(img_fields):
            if img_field and hasattr(img_field, "read"):
                ref_mime = (getattr(img_field, "content_type", "") or "").split(";", 1)[0].strip().lower()
                if ref_mime and ref_mime not in REFERENCE_MIME_EXT and not _generic_upload_mime(ref_mime):
                    raise HTTPException(400, f"{name}[{index}] 文件类型不受支持（{ref_mime}）")
                content = await img_field.read(MAX_REFERENCE_IMAGE_BYTES + 1)
                if len(content) > MAX_REFERENCE_IMAGE_BYTES:
                    raise HTTPException(400, f"{name}[{index}] 超过 {MAX_REFERENCE_IMAGE_BYTES // mib} MiB 限制")
                total_upload_bytes += len(content)
                if total_upload_bytes > MAX_REFERENCE_TOTAL_BYTES:
                    raise HTTPException(400, f"参考素材总大小超过 {MAX_REFERENCE_TOTAL_BYTES // mib} MiB 限制")
                ref_mime = ref_mime or "application/octet-stream"
                ref_image_data.append(
                    f"data:{ref_mime};base64,{base64.b64encode(content).decode('ascii')}")
            elif isinstance(img_field, str) and img_field.strip():
                ref_image_data.append(img_field.strip())
            else:
                raise HTTPException(400, f"{name}[{index}] 不是有效素材引用")
    else:
        body = await request.json()
        async_mode = body.get("async", False)
        prompt = body.get("prompt") or ""
        model = body.get("model") or "muse-image"
        size = body.get("size")
        aspect_ratio = body.get("aspect_ratio")
        response_format = body.get("response_format") or "url"
        timeout = body.get("timeout")
        raw_images = body.get("images")
        if raw_images is not None and not isinstance(raw_images, list):
            raise HTTPException(400, "images 必须是数组")
        legacy = [body.get("reference_image"), body.get("image_url"), body.get("image")]
        ref_image_data = _reference_list(raw_images, legacy, "images", {
            name: body.get(name) for name in ("videos", "audios", "files")})

    if not prompt:
        prompt = "参考此图片并进行生图创作"

    req_obj = ImageRequest(
        prompt=prompt,
        model=model,
        size=size,
        aspect_ratio=aspect_ratio,
        response_format=response_format,
        timeout=timeout,
        images=ref_image_data,
        **{"async": async_mode}
    )
    ref_image_data = await asyncio.to_thread(
        _prepare_reference_images, ref_image_data)
    full_prompt = build_image_prompt(req_obj, _reference_kinds(ref_image_data))
    gen_timeout = timeout or CFG.image_timeout
    if req_obj.async_:
        return _queue_image(req_obj, full_prompt, ref_image_data)
    try:
        res, _acc = await asyncio.to_thread(
            _run_generation, full_prompt, "image", gen_timeout,
            reference_images=ref_image_data)
    except MuseNeedInputError as exc:
        return {
            "needs_input": True,
            "thread_url": exc.thread_url or "",
            "account": exc.account_id or "",
            "reply_text": exc.reply_text or str(exc),
            "options": exc.options or [],
            "error": {"message": exc.reply_text or str(exc)},
        }
    except MuseAuthError as exc:
        raise HTTPException(401, str(exc)) from exc
    except MuseGenerationError as exc:
        raise HTTPException(502, str(exc)) from exc

    return _image_response(req_obj, res)


# ------------------------- 生视频（异步任务） -------------------------
async def _video_request_from_form(request: Request) -> VideoRequest:
    """[Muse Studio] 兼容画布的 multipart /v1/videos（OpenAI Sora 风格字段）。

    画布会把同一张图同时放进 images 与 image[] / first_frame，这里只取一组避免重复上传。
    """
    form = await request.form()

    async def _files(*names: str) -> list[str]:
        for name in names:
            values = [v for v in form.getlist(name) if v not in (None, "")]
            if not values:
                continue
            out = []
            for v in values:
                if hasattr(v, "read"):
                    content = await v.read(MAX_REFERENCE_IMAGE_BYTES + 1)
                    if len(content) > MAX_REFERENCE_IMAGE_BYTES:
                        raise HTTPException(400, f"{name} 超过大小限制")
                    mime = (getattr(v, "content_type", "") or "application/octet-stream").split(";", 1)[0]
                    out.append(f"data:{mime};base64,{base64.b64encode(content).decode('ascii')}")
                elif isinstance(v, str) and v.strip():
                    out.append(v.strip())
            return out
        return []

    def _int(value) -> int | None:
        try:
            return int(float(str(value)))
        except (TypeError, ValueError):
            return None

    def _bool(value) -> bool | None:
        if value is None:
            return None
        s = str(value).strip().lower()
        if s in ("true", "1", "on", "yes"):
            return True
        if s in ("false", "0", "off", "no"):
            return False
        return None

    size = form.get("size") or None
    ratio = form.get("ratio") or form.get("aspect_ratio") or None
    return VideoRequest(
        prompt=str(form.get("prompt") or ""),
        model=str(form.get("model") or "muse-video"),
        duration=_int(form.get("seconds") or form.get("duration")),
        size=str(size) if size else None,
        aspect_ratio=str(ratio) if ratio else None,
        resolution=str(form.get("resolution_name") or form.get("resolution") or "") or None,
        fps=_int(form.get("fps")),
        generate_audio=_bool(form.get("generate_audio")),
        timeout=_int(form.get("timeout")),
        extra=str(form.get("extra") or "") or None,
        mode=str(form.get("mode") or "") or None,
        thread_url=str(form.get("thread_url") or "") or None,
        account_id=str(form.get("account_id") or "") or None,
        images=await _files("images", "image[]", "image", "first_frame") or None,
        videos=await _files("videos", "video[]", "video") or None,
        audios=await _files("audios", "audio[]", "audio") or None,
    )


@app.post("/v1/videos")
@app.post("/v1/videos/generations")
async def create_video(request: Request, _=Depends(auth)):
    if (request.headers.get("content-type") or "").lower().startswith("multipart/form-data"):
        req = await _video_request_from_form(request)
    else:
        try:
            req = VideoRequest(**(await request.json()))
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(422, f"请求参数校验失败：{exc}") from exc
    if not req.prompt.strip():
        raise HTTPException(400, "prompt 不能为空")
    ref_images = await asyncio.to_thread(
        _prepare_reference_images, _video_references(req))

    prompt = build_video_prompt(req, _reference_kinds(ref_images))
    req_dur = max(1, min(60, int(req.duration or 6)))
    base_timeout = req.timeout or CFG.video_timeout
    # >10s 长视频涉及 Muse 云端多段生成拼接及大体积 MP4 慢速回传，自动扩容单任务超时上限（最高 3600s）
    timeout = min(3600, max(base_timeout, 1800 + req_dur * 30)) if (not req.timeout and req_dur > 10) else base_timeout
    task = store.create_task("video", req.prompt)
    store.update_task(
        task["id"],
        api_prompt=prompt,
        duration=req_dur,
        queue_elapsed=0.0,
        progress=10,
        stage_text="排队等待号池空闲账号槽位...",
    )

    def worker():
        timing = TaskTiming(store, task["id"])
        def _on_acquired():
            timing.acquired()
            store.update_task(
                task["id"],
                progress=15,
                stage_text="已分配账号，正在连接 Muse…",
            )
        try:
            def prog_cb(p, stage_text: str = "", thread_url: str = ""):
                extra_fields = {"stage_text": stage_text} if stage_text else {}
                if thread_url:
                    extra_fields["thread_url"] = thread_url
                store.update_task(task["id"], progress=p, **extra_fields)
            res, acc_id = _run_generation(prompt, "video", timeout, account_id=req.account_id or None,
                                          on_progress=prog_cb,
                                          reference_images=ref_images, on_acquired=_on_acquired, on_account=timing.account,
                                          on_queue=timing.queued, on_error=timing.error,
                                          thread_url=req.thread_url or None)
            _finish_video(task, res, acc_id, **timing.finish())
        except MuseNeedInputError as exc:
            store.update_task(
                task["id"], status="needs_input",
                **timing.finish(),
                error=exc.reply_text or str(exc),
                needs_input=True,
                thread_url=exc.thread_url or "",
                account=exc.account_id or "",
                reply_text=exc.reply_text or str(exc),
                options=exc.options or [],
            )
        except Exception as exc:  # noqa: BLE001
            store.update_task(task["id"], status="failed",
                              **timing.finish(), error=str(exc))

    threading.Thread(target=worker, daemon=True).start()
    return {"id": task["id"], "task_id": task["id"], "object": "video.task", "status": "queued",
            "progress": 10, "created_at": task["created_at"]}


def _finish_video(task, result, account, **timing):
    url = media_url(result["filename"])
    thread_url = result.get("thread_url") or task.get("thread_url") or ""
    reply = result.get("reply_text") or task.get("reply_text") or ""
    store.update_task(task["id"], status="completed", progress=100, stage_text="", account=account,
                      error=None, url=url, thread_url=thread_url, reply_text=reply, video={"url": url},
                      result={"url": url, "filename": result["filename"], "bytes": result["size"],
                              "kind": result["kind"], "thread_url": thread_url, "reply_text": reply}, **timing)


def _can_retrieve(task):
    return bool(task.get("kind") == "video" and task.get("account") and (task.get("api_prompt") or "").strip()
                and re.fullmatch(r"https://muse\.ai/thread/(?!new$)[\w-]+", task.get("thread_url") or ""))


_retrieve_lock = threading.Lock()


@app.post("/v1/videos/{task_id}/retrieve")
def retrieve_video(task_id: str, _=Depends(auth)):
    with _retrieve_lock:
        task = store.get_task(task_id)
        if not task or task.get("kind") != "video":
            raise HTTPException(404, "原视频任务不存在")
        name = (task.get("result") or {}).get("filename")
        if task["status"] == "completed" and name and not os.path.isfile(os.path.join(CFG.media_dir, name)) and _can_retrieve(task):
            store.update_task(task_id, status="failed", url=None, result=None, video=None)
        if task["status"] in ("queued", "processing", "completed"):
            return {"status": task["status"]}
        if task["status"] != "failed" or not _can_retrieve(task):
            raise HTTPException(409, "没有可核对的原对话")
        store.update_task(task_id, status="queued", error=None, progress=85, stage_text="等待原账号空闲，准备取回…")

    def worker():
        try:
            result, aid = _run_generation(task["api_prompt"], "retrieve", 120,
                account_id=task["account"], thread_url=task["thread_url"],
                on_acquired=lambda: store.update_task(task_id, status="processing", progress=88,
                                                     stage_text="正在原 Muse 对话中查找视频…"))
            _finish_video(task, result, aid)
        except Exception as exc:
            store.update_task(task_id, status="failed", error=str(exc), stage_text="")

    threading.Thread(target=worker, daemon=True).start()
    return {"status": "queued"}


@app.get("/v1/videos/{task_id}")
@app.get("/v1/videos/generations/{task_id}")
def get_video(task_id: str, _=Depends(auth)):
    t = store.get_task(task_id)
    if not t:
        raise HTTPException(404, "task 不存在")
    out = dict(t)
    status = out.get("status")
    if status in ("succeeded", "success", "done"):
        out["status"] = "completed"
    if out.get("status") == "completed":
        out["progress"] = 100
        name = (out.get("result") or {}).get("filename")
        if name and not os.path.isfile(os.path.join(CFG.media_dir, name)):
            out.update(status="failed", error="本地视频文件不存在")
            if _can_retrieve(out):
                out["recoverable"] = True
            return {**out, "url": None, "video": None, "error": {"message": out["error"]}}
    elif out.get("status") == "processing":
        # Progress reports observed milestones only; Muse exposes no percentage.
        out["progress"] = max(out.get("progress", 0) or 0, 15)
    vurl = out.get("url")
    if not vurl and isinstance(out.get("result"), dict):
        vurl = out["result"].get("url")
    if vurl:
        out["url"] = vurl
        if "video" not in out:
            out["video"] = {"url": vurl}
    # [Muse Studio] OpenAI 风格错误对象，画布读取 error.message
    if out.get("status") == "failed":
        out["recoverable"] = _can_retrieve(out)
        if isinstance(out.get("error"), str):
            out["error"] = {"message": out["error"]}
    return out


class MuseFollowupRequest(BaseModel):
    thread_url: str | None = None
    prompt: str = ""
    account_id: str | None = None
    expect: str = "any"
    images: list | None = None
    sync_only: bool = False
    timeout: int | None = None


@app.post("/v1/muse/followup")
async def create_muse_followup(req: MuseFollowupRequest, _=Depends(auth)):
    """[Muse Studio] 在 Muse 对话线程中自由多轮对话（支持新建线程或续接原线程、支持上传参考图、完整返回多气泡与多份视频/图片/音频）。"""
    thread_url = (req.thread_url or "").strip()
    if thread_url and "/thread/" not in thread_url:
        thread_url = ""
    prompt = (req.prompt or "").strip()
    if req.sync_only:
        if not thread_url:
            raise HTTPException(400, "同步原线程历史需要有效的 thread_url")
    elif not prompt:
        raise HTTPException(400, "对话内容不能为空")

    ref_images = await asyncio.to_thread(_prepare_reference_images, req.images or []) if req.images else []
    base_followup_timeout = 180 if req.sync_only else max(CFG.video_timeout, 2400)
    timeout = req.timeout or base_followup_timeout
    task = store.create_task("followup", prompt or "[同步原线程对话]")
    store.update_task(
        task["id"],
        api_prompt=prompt,
        thread_url=thread_url,
        account=req.account_id or "",
        queue_elapsed=0.0,
        progress=10,
        stage_text="正在读取原 Muse 线程记录..." if req.sync_only else ("排队等待原线程账号空闲..." if thread_url else "排队分配 Muse 对话账号..."),
    )

    def worker():
        timing = TaskTiming(store, task["id"])
        def _on_acquired():
            timing.acquired()
            store.update_task(
                task["id"],
                progress=15,
                stage_text="正在拉取原线程全部气泡..." if req.sync_only else ("已接入原 Muse 对话线程，正在发送消息..." if thread_url else "已新建 Muse 对话线程，正在发送消息..."),
            )
        try:
            def prog_cb(p, stage_text: str = ""):
                extra_fields = {"stage_text": stage_text} if stage_text else {}
                store.update_task(task["id"], progress=p, **extra_fields)
            res, acc_id = _run_generation(
                prompt,
                "followup",
                timeout,
                account_id=req.account_id or None,
                reference_images=ref_images,
                on_progress=prog_cb,
                on_acquired=_on_acquired,
                on_account=timing.account,
                on_queue=timing.queued,
                on_error=timing.error,
                thread_url=thread_url or None,
                allow_text_only=True,
                sync_only=req.sync_only,
            )
            raw_media = res.get("media_items") or []
            enriched_media = []
            for m in raw_media:
                fn = m.get("filename") or ""
                if not fn:
                    continue
                enriched_media.append({
                    "kind": m.get("kind") or "image",
                    "url": media_url(fn),
                    "filename": fn,
                    "bytes": m.get("size") or 0,
                    "mime": m.get("mime") or "",
                    "w": m.get("w") or 0,
                    "h": m.get("h") or 0,
                })
            primary_m = enriched_media[0] if enriched_media else None
            store.update_task(
                task["id"],
                status="completed",
                progress=100,
                stage_text="",
                account=acc_id,
                **timing.finish(),
                media_kind=primary_m["kind"] if primary_m else (res.get("kind") or "text"),
                url=primary_m["url"] if primary_m else None,
                thread_url=res.get("thread_url") or thread_url,
                reply_text=res.get("reply_text") or "",
                bubbles=res.get("bubbles") or [],
                media_items=enriched_media,
                steps=res.get("steps") or [],
                history=res.get("history") or [],
                options=res.get("options") or [],
                **(
                    {"result": {
                        "url": primary_m["url"],
                        "filename": primary_m["filename"],
                        "bytes": primary_m["bytes"],
                        "kind": primary_m["kind"],
                    }}
                    if primary_m
                    else {}
                ),
            )
        except MuseNeedInputError as exc:
            store.update_task(
                task["id"], status="completed", progress=100, stage_text="", account=exc.account_id or req.account_id or "",
                **timing.finish(),
                media_kind="text",
                thread_url=exc.thread_url or thread_url,
                reply_text=exc.reply_text or str(exc),
                bubbles=[exc.reply_text or str(exc)],
                media_items=[],
                steps=[{"type": "text", "text": exc.reply_text or str(exc)}],
                options=exc.options or [],
            )
        except Exception as exc:  # noqa: BLE001
            store.update_task(task["id"], status="failed", stage_text="", **timing.finish(), error=str(exc))

    threading.Thread(target=worker, daemon=True).start()
    return {"id": task["id"], "task_id": task["id"], "status": "queued", "progress": 10}


@app.get("/v1/muse/followup/{task_id}")
def get_muse_followup(task_id: str, _=Depends(auth)):
    t = store.get_task(task_id)
    if not t:
        raise HTTPException(404, "task 不存在")
    out = dict(t)
    if out.get("status") == "failed" and isinstance(out.get("error"), str):
        out["error"] = {"message": out["error"]}
    return out


class EcommerceTtsRequest(BaseModel):
    text: str
    voice: str = "xiaoxiao"
    rate: str = "+0%"


class EcommerceComposeShot(BaseModel):
    video_url: str
    audio_url: str | None = None
    audio_duration: float | None = None
    duration: float | None = None
    subtitle: str | None = None


class EcommerceComposeRequest(BaseModel):
    shots: list[EcommerceComposeShot]
    aspect_ratio: str = "9:16"
    transition: str = "cut"
    bgm_url: str | None = None
    bgm_volume: float = 0.12


@app.post("/v1/ecommerce/tts")
async def ecommerce_tts(req: EcommerceTtsRequest, _=Depends(auth)):
    """[Muse Studio] 带货视频逐镜口播配音合成，返回音频 URL 与真实时长。"""
    from ecommerce_composer import synthesize_tts
    try:
        res = await synthesize_tts(req.text, req.voice, CFG.media_dir, rate=req.rate)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"配音合成失败：{exc}") from exc
    return {
        "url": media_url(res["filename"]),
        "filename": res["filename"],
        "duration_sec": res["duration_sec"],
        "voice": res["voice"],
    }


@app.post("/v1/ecommerce/compose")
async def ecommerce_compose(req: EcommerceComposeRequest, _=Depends(auth)):
    """[Muse Studio] 带货视频成片合成：配音拉齐(≤2x慢放+≤1s末帧定格) + 整句加粗字幕 + 转场 + BGM。"""
    from ecommerce_composer import compose_ecommerce_video
    if not req.shots:
        raise HTTPException(400, "至少需要 1 个已生成的分镜视频")
    try:
        res = await asyncio.to_thread(
            compose_ecommerce_video,
            [s.model_dump() for s in req.shots],
            CFG.media_dir,
            aspect_ratio=req.aspect_ratio,
            transition=req.transition,
            bgm_url=req.bgm_url,
            bgm_volume=req.bgm_volume,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"成片合成失败：{exc}") from exc
    return {
        "url": media_url(res["filename"]),
        "filename": res["filename"],
        "duration_sec": res["duration_sec"],
        "bytes": res["size"],
    }


# ------------------------- 带货视频队列状态机 -------------------------
from ecommerce_pipeline import EcommerceJobStore, EcommercePipelineRunner

ECOM_JOB_STORE = EcommerceJobStore(os.path.join(CFG.data_dir, "ecommerce_jobs.json"))
ECOM_PIPELINE = EcommercePipelineRunner(
    ECOM_JOB_STORE,
    cfg=CFG,
    account_pool=ACCOUNT_POOL,
    engine=engine,
    account_store=store,
    media_url_fn=media_url,
    build_prompt_fn=build_video_prompt,
    prepare_refs_fn=_prepare_reference_images,
    reference_kinds_fn=_reference_kinds,
    bind_proxy_fn=_bind_account_proxy,
    clear_proxy_fn=_clear_account_proxy,
    renew_persist_fn=_renew_and_persist,
    sync_cookies_fn=_sync_cookies,
)


class EcommerceJobShotInput(BaseModel):
    role: str = "demo"
    visual_prompt: str
    voiceover: str = ""
    ref_image_url: str = ""
    keyframe_url: str = ""
    duration: int = 6
    same_scene_as_prev: bool = False


class EcommerceJobCreateRequest(BaseModel):
    product_name: str
    aspect_ratio: str = "9:16"
    voice: str = "xiaoxiao"
    visual_bible: str = ""
    transition: str = "cut"
    bgm_url: str = ""
    bgm_volume: float = 0.12
    account_id: str | None = None
    thread_url: str | None = None
    shots: list[EcommerceJobShotInput]


class EcommerceHumanActionRequest(BaseModel):
    action: str  # retry | degrade_kenburns | skip


@app.post("/v1/ecommerce/jobs")
def create_ecommerce_job(req: EcommerceJobCreateRequest, _=Depends(auth)):
    """[Muse Studio] 创建一个带货商品队列任务：任务内同页同线程串行+质检+配音拉齐+合成，产品间并行。"""
    if not req.shots:
        raise HTTPException(400, "至少需要 1 个分镜")
    shots_data = [
        {
            "index": i + 1,
            "role": s.role,
            "visual_prompt": s.visual_prompt,
            "voiceover": s.voiceover,
            "ref_image_url": s.ref_image_url,
            "keyframe_url": s.keyframe_url,
            "duration": max(3, min(60, int(s.duration or 6))),
            "same_scene_as_prev": bool(s.same_scene_as_prev) if i > 0 else False,
            "status": "pending",
            "elapsed_sec": 0.0,
            "qc_records": [],
            "qc_frames": [],
        }
        for i, s in enumerate(req.shots)
    ]
    job = ECOM_JOB_STORE.create({
        "product_name": req.product_name,
        "aspect_ratio": req.aspect_ratio,
        "voice": req.voice,
        "visual_bible": req.visual_bible,
        "transition": req.transition,
        "bgm_url": req.bgm_url,
        "bgm_volume": req.bgm_volume,
        "account_id": req.account_id or "",
        "thread_url": req.thread_url or "",
        "shots": shots_data,
    })
    ECOM_PIPELINE.start_job(job["id"])
    return job


@app.get("/v1/ecommerce/jobs")
def list_ecommerce_jobs(limit: int = 20, _=Depends(auth)):
    return {"jobs": ECOM_JOB_STORE.list_jobs(limit=limit)}


@app.get("/v1/ecommerce/jobs/{job_id}")
def get_ecommerce_job(job_id: str, _=Depends(auth)):
    job = ECOM_JOB_STORE.get(job_id)
    if not job:
        raise HTTPException(404, "带货任务不存在")
    return job


@app.post("/v1/ecommerce/jobs/{job_id}/resume")
def resume_ecommerce_job(job_id: str, _=Depends(auth)):
    """[Muse Studio] 崩溃续跑：从最后一镜已完成处继续执行，绝不整商品重跑。"""
    job = ECOM_JOB_STORE.get(job_id)
    if not job:
        raise HTTPException(404, "带货任务不存在")
    ECOM_JOB_STORE.mutate(job_id, lambda j: (
        j.__setitem__("status", "queued"),
        j.__setitem__("error", ""),
    ))
    ECOM_PIPELINE.start_job(job_id)
    return ECOM_JOB_STORE.get(job_id)


@app.post("/v1/ecommerce/jobs/{job_id}/shots/{shot_index}/action")
def act_on_ecommerce_shot(job_id: str, shot_index: int, req: EcommerceHumanActionRequest, _=Depends(auth)):
    """[Muse Studio] 质检门人工三选一：retry（再重生）/ degrade_kenburns（原图慢推降级）/ skip（弃镜）。"""
    try:
        return ECOM_PIPELINE.handle_human_action(job_id, shot_index, req.action)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"质检处置失败：{exc}") from exc


@app.get("/v1/videos/{task_id}/content")
def get_video_content(task_id: str, _=Depends(auth)):
    """[Muse Studio] OpenAI 兼容：直接下载任务生成的视频文件。"""
    t = store.get_task(task_id)
    if not t:
        raise HTTPException(404, "task 不存在")
    result = t.get("result") if isinstance(t.get("result"), dict) else {}
    name = os.path.basename(result.get("filename") or "")
    if not name:
        raise HTTPException(409, "视频尚未生成完成")
    path = os.path.join(CFG.media_dir, name)
    if not os.path.isfile(path):
        raise HTTPException(404, "视频文件不存在")
    return FileResponse(path, media_type="video/mp4", filename=name)


# ------------------------- 对话（OpenAI 兼容） -------------------------
def _sse(obj: dict) -> str:
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


def _chat_chunk(cid: str, created: int, model: str, delta: dict,
                finish: str | None = None) -> dict:
    return {"id": cid, "object": "chat.completion.chunk", "created": created,
            "model": model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}


def _want_usage(stream_options) -> bool:
    """下游（LangChain、部分 SDK / 智能体框架）会带
    `stream_options.include_usage=true`，要求在 [DONE] 之前补一个
    `choices: []` + `usage` 的分片。不发的话少数框架会一直等 usage 而卡住。"""
    if isinstance(stream_options, dict):
        return bool(stream_options.get("include_usage"))
    return False


def _pace_text(text: str, chunk_size: int = 2, delay: float = 0.012):
    """把大块文本平滑切分为仿原生 LLM 打字机的微流式 Token。
    若传入文本本身微小（<= 3 字），直接秒级放行，零延迟；
    若传入文本是大块（如 DOM 批量刷新），按每 chunk_size 字间隔 delay 平滑输出。
    """
    if not text:
        return
    if len(text) <= 3 or delay <= 0:
        yield text
        return
    for i in range(0, len(text), chunk_size):
        yield text[i:i + chunk_size]
        if i + chunk_size < len(text):
            time.sleep(delay)


_SSE_HEADERS = {
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
    "Connection": "keep-alive",
}


@app.post("/v1/chat/completions")
async def chat_completions(req: ChatRequest, _=Depends(auth)):
    """OpenAI 兼容的对话接口 —— 各类智能体客户端都能接。

    说明：muse.ai 网页是**自动路由**的 agent，界面上没有模型选择器，所有请求
    都会落到同一个网页助手（自称 Koda，底层是 Muse 系列语言模型）。所以
    `model` 字段只用于兼容下游，不影响路由结果。

    请求带 `tools` 时，会注入【工具调用协议】并把模型输出的 JSON 解析回
    `tool_calls`（muse.ai 没有原生 function calling，这层属于协议适配）。

    对话与生图/生视频共用同一个浏览器实例，靠 `GEN_LOCK` 串行。
    """
    prompt = build_chat_prompt(req.messages) or (req.prompt or "").strip()
    if not prompt:
        raise HTTPException(400, "messages 为空")

    raw_chat_images = _extract_chat_images(req.messages)
    ref_images = (
        await asyncio.to_thread(_prepare_reference_images, raw_chat_images)
        if raw_chat_images
        else []
    )
    if ref_images:
        prompt = (
            f"【已随本条消息附上 {len(ref_images)} 张参考图片，请直接仔细观察附件图片内容并只回复纯文本/严格按要求输出 JSON，严禁调用生图或生视频】\n\n"
            + prompt
        )

    # 工具调用协议默认不注入 —— 实测 muse.ai 的助手会明确拒绝输出"伪工具调用"，
    # 注入反而污染正常回答；详见 config.py 的 tool_protocol 注释。
    tool_note = build_tools_prompt(req.tools) if CFG.tool_protocol else ""
    if tool_note:
        # 放在末尾：开头是 agent 自己的 system 提示，夹在中间容易被忽略；
        # 紧贴用户消息之前，模型对末尾指令的遵守度明显更高。
        prompt = prompt + "\n\n" + tool_note

    model = resolve_model(req.model, default="muse-spark")
    timeout = int(req.timeout or CFG.chat_timeout)
    acc = store.pick_account(rotate=True)
    if not acc:
        raise HTTPException(400, "没有可用账号，请先在管理页面导入 cookie")

    cid = "chatcmpl-" + uuid.uuid4().hex[:24]
    created = int(time.time())
    acc_id = acc["id"]
    cookies = acc["cookies"]
    expires = acc.get("cookies_exp")

    def tool_call_deltas(calls: list[dict]) -> list[list[dict]]:
        """按 OpenAI 习惯分两片发：先 id/name，再 arguments 全文。"""
        head = [{"index": i, "id": c["id"], "type": "function",
                 "function": {"name": c["function"]["name"], "arguments": ""}}
                for i, c in enumerate(calls)]
        body = [{"index": i, "function": {"arguments": c["function"]["arguments"]}}
                for i, c in enumerate(calls)]
        return [head, body]

    if req.stream:
        def sync_stream():
            try:
                # 握手建立瞬间立即发送 role: assistant 首包，让下游客户端秒级捕获光标
                yield _sse(_chat_chunk(cid, created, model, {"role": "assistant"}))

                stream_gen = safe_chat_stream(
                    cookies, prompt, expires, timeout, account_id=acc_id,
                    reference_images=ref_images,
                )
                if not tool_note:
                    for chunk in stream_gen:
                        for piece in _pace_text(chunk):
                            yield _sse(_chat_chunk(cid, created, model, {"content": piece}))
                    yield _sse(_chat_chunk(cid, created, model, {}, finish="stop"))
                else:
                    buf, mode = "", None
                    for chunk in stream_gen:
                        if mode == "text":
                            for piece in _pace_text(chunk):
                                yield _sse(_chat_chunk(cid, created, model, {"content": piece}))
                            continue
                        buf += chunk
                        if mode is None:
                            head = buf.lstrip()
                            if len(head) >= 2:
                                if head[0] in "{[" or head.startswith("```"):
                                    mode = "maybe_tool"
                                else:
                                    mode = "text"
                                    for piece in _pace_text(buf):
                                        yield _sse(_chat_chunk(cid, created, model, {"content": piece}))
                                    buf = ""
                    if mode == "text":
                        yield _sse(_chat_chunk(cid, created, model, {}, finish="stop"))
                    else:
                        calls, rest = parse_tool_calls(buf)
                        if calls:
                            if rest:
                                for piece in _pace_text(rest):
                                    yield _sse(_chat_chunk(cid, created, model, {"content": piece}))
                            for piece in tool_call_deltas(calls):
                                yield _sse(_chat_chunk(cid, created, model, {"tool_calls": piece}))
                            yield _sse(_chat_chunk(cid, created, model, {}, finish="tool_calls"))
                        else:
                            if buf:
                                for piece in _pace_text(buf):
                                    yield _sse(_chat_chunk(cid, created, model, {"content": piece}))
                            yield _sse(_chat_chunk(cid, created, model, {}, finish="stop"))
                if _want_usage(req.stream_options):
                    yield _sse({"id": cid, "object": "chat.completion.chunk",
                                "created": created, "model": model,
                                "choices": [],
                                "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}})
                yield "data: [DONE]\n\n"
                store.mark(acc_id, True, "")
            except MuseAuthError as exc:
                store.mark(acc_id, False, str(exc))
                yield _sse({"error": {"message": str(exc), "type": "auth_error", "code": 401}})
            except MuseGenerationError as exc:
                store.mark(acc_id, True, f"助手超时: {str(exc)[:60]}")
                try:
                    engine.reset_thread()
                except Exception:
                    pass
                yield _sse({"error": {"message": str(exc), "type": "server_error", "code": 502}})
            except Exception as exc:
                yield _sse({"error": {"message": f"内部错误: {exc}", "type": "server_error", "code": 500}})
        return StreamingResponse(sync_stream(), media_type="text/event-stream", headers=_SSE_HEADERS)

    def run() -> str:
        return "".join(safe_chat_stream(
            cookies, prompt, expires, timeout, account_id=acc_id,
            reference_images=ref_images,
        ))

    try:
        text = await asyncio.to_thread(run)
    except MuseAuthError as exc:
        raise HTTPException(401, str(exc))
    except MuseGenerationError as exc:
        raise HTTPException(502, str(exc))

    usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
    if tool_note:
        calls, rest = parse_tool_calls(text)
        if calls:
            return {"id": cid, "object": "chat.completion", "created": created,
                    "model": model,
                    "choices": [{"index": 0, "finish_reason": "tool_calls",
                                 "message": {"role": "assistant",
                                             "content": rest or None,
                                             "tool_calls": calls}}],
                    "usage": usage}
    return {"id": cid, "object": "chat.completion", "created": created,
            "model": model,
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": text}}],
            "usage": usage}


def _responses_messages(req: ResponsesRequest) -> list[ChatMessage]:
    """把 Responses API 的 instructions / input 归一成 messages。"""
    msgs: list[ChatMessage] = []
    if req.instructions:
        msgs.append(ChatMessage(role="system", content=req.instructions))
    inp = req.input
    if isinstance(inp, str):
        msgs.append(ChatMessage(role="user", content=inp))
        return msgs
    if isinstance(inp, list):
        for item in inp:
            if isinstance(item, str):
                msgs.append(ChatMessage(role="user", content=item))
                continue
            if not isinstance(item, dict):
                continue
            itype = item.get("type")
            if item.get("role"):                      # message 形态
                msgs.append(ChatMessage(role=item["role"],
                                        content=item.get("content")))
            elif itype == "input_text":
                msgs.append(ChatMessage(role="user", content=item.get("text")))
            elif itype == "input_image":
                msgs.append(ChatMessage(role="user", content=[item]))
            elif itype == "function_call_output":
                msgs.append(ChatMessage(role="user", content="【工具执行结果】\n"
                                        + str(item.get("output") or "")))
            elif itype == "function_call":
                msgs.append(ChatMessage(role="assistant", content="【请求调用工具】"
                                        + str(item.get("name") or "")))
    return msgs


def _sse_event(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


@app.post("/v1/responses")
async def responses_api(req: ResponsesRequest, _=Depends(auth)):
    """OpenAI Responses API —— 画布看图分析与新版 Codex 走这个端点。"""
    msgs = _responses_messages(req)
    prompt = build_chat_prompt(msgs)
    if not prompt:
        raise HTTPException(400, "input 为空")

    raw_chat_images = _extract_chat_images(msgs)
    ref_images = (
        await asyncio.to_thread(_prepare_reference_images, raw_chat_images)
        if raw_chat_images
        else []
    )
    if ref_images:
        prompt = (
            f"【已随本条消息附上 {len(ref_images)} 张参考图片，请直接仔细观察附件图片内容并只回复纯文本/严格按要求输出 JSON，严禁调用生图或生视频】\n\n"
            + prompt
        )

    model = resolve_model(req.model, default="muse-spark")
    timeout = int(req.timeout or CFG.chat_timeout)
    acc = store.pick_account(rotate=True)
    if not acc:
        raise HTTPException(400, "没有可用账号，请先在管理页面导入 cookie")

    rid = "resp_" + uuid.uuid4().hex[:24]
    mid = "msg_" + uuid.uuid4().hex[:24]
    created = int(time.time())
    acc_id, cookies, expires = acc["id"], acc["cookies"], acc.get("cookies_exp")

    def envelope(status: str, text: str = "", error_message: str = "") -> dict:
        done = status == "completed"
        out = {
            "id": rid, "object": "response", "created_at": created,
            "status": status, "model": model,
            "output": [{"type": "message", "id": mid, "role": "assistant",
                        "status": "completed" if done else "in_progress",
                        "content": ([{"type": "output_text", "text": text,
                                      "annotations": []}] if text else [])}],
            "usage": {"input_tokens": 0, "output_tokens": 0,
                      "total_tokens": 0},
        }
        if error_message:
            out["error"] = {"message": error_message, "code": "server_error"}
        return out

    if req.stream:
        def sync_stream():
            try:
                yield _sse_event("response.created", {
                    "type": "response.created",
                    "response": envelope("in_progress")})
                yield _sse_event("response.output_item.added", {
                    "type": "response.output_item.added", "output_index": 0,
                    "item": {"id": mid, "type": "message", "role": "assistant",
                             "status": "in_progress", "content": []}})
                yield _sse_event("response.content_part.added", {
                    "type": "response.content_part.added", "item_id": mid,
                    "output_index": 0, "content_index": 0,
                    "part": {"type": "output_text", "text": "",
                             "annotations": []}})
                full = ""
                for chunk in safe_chat_stream(
                    cookies, prompt, expires, timeout, account_id=acc_id,
                    reference_images=ref_images,
                ):
                    full += chunk
                    yield _sse_event("response.output_text.delta", {
                        "type": "response.output_text.delta", "item_id": mid,
                        "output_index": 0, "content_index": 0, "delta": chunk})
                yield _sse_event("response.output_text.done", {
                    "type": "response.output_text.done", "item_id": mid,
                    "output_index": 0, "content_index": 0, "text": full})
                yield _sse_event("response.output_item.done", {
                    "type": "response.output_item.done", "output_index": 0,
                    "item": {"id": mid, "type": "message", "role": "assistant",
                             "status": "completed",
                             "content": [{"type": "output_text", "text": full,
                                          "annotations": []}]}})
                yield _sse_event("response.completed", {
                    "type": "response.completed",
                    "response": envelope("completed", full)})
            except MuseAuthError as exc:
                store.mark(acc_id, False, str(exc))
                log.warning("responses 流式认证失败: %s", exc)
                yield _sse_event("response.failed", {
                    "type": "response.failed",
                    "error": {"message": str(exc), "code": "auth_error"},
                    "response": envelope("failed", error_message=str(exc))})
            except Exception as exc:  # noqa: BLE001
                log.warning("responses 流式失败: %s", exc)
                yield _sse_event("response.failed", {
                    "type": "response.failed",
                    "error": {"message": str(exc), "code": "server_error"},
                    "response": envelope("failed", error_message=str(exc))})
        return StreamingResponse(sync_stream(), media_type="text/event-stream", headers=_SSE_HEADERS)

    def run() -> str:
        return "".join(safe_chat_stream(
            cookies, prompt, expires, timeout, account_id=acc_id,
            reference_images=ref_images,
        ))

    try:
        text = await asyncio.to_thread(run)
    except MuseAuthError as exc:
        raise HTTPException(401, str(exc))
    except MuseGenerationError as exc:
        raise HTTPException(502, str(exc))

    return envelope("completed", text)


@app.get("/v1/media/{name}")
def get_media(name: str):
    if "/" in name or "\\" in name or ".." in name:
        raise HTTPException(400, "非法文件名")
    p = os.path.join(CFG.media_dir, name)
    if not os.path.isfile(p):
        raise HTTPException(404, "文件不存在")
    return FileResponse(p)


@app.get("/admin/generation-queue")
def get_generation_queue(_=Depends(auth)):
    return QUEUE_POLICY.settings()

@app.put("/admin/generation-queue")
def save_generation_queue(req: QueueSettings, _=Depends(auth)):
    QUEUE_POLICY.save(req)
    return QUEUE_POLICY.settings()

@app.get("/v1/media/{name}/thumbnail")
def get_media_thumbnail(name: str):
    try:
        path = video_thumbnail(CFG.media_dir, os.path.join(CFG.data_dir, "thumbnails"), name)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except FileNotFoundError:
        raise HTTPException(404, "文件不存在")
    except ThumbnailUnavailable:
        raise HTTPException(503, "视频缩略图暂不可用")
    return FileResponse(path, media_type="image/jpeg",
                        headers={"Cache-Control": "public, max-age=86400"})


def _clear_media_thumbnail(name: str):
    try:
        clear_thumbnail(os.path.join(CFG.data_dir, "thumbnails"), name)
    except OSError:
        log.warning("Could not remove cached thumbnail for %s", name)


# ------------------------- 管理：总览 -------------------------
@app.get("/admin/status")
def admin_status(_=Depends(auth)):
    base = _public_base()
    return {
        "accounts": store.list_accounts(),
        "stats": store.stats(),
        "generation_queue": QUEUE_POLICY.settings(),
        "tasks": store.list_tasks(20),
        "media_count": len(os.listdir(CFG.media_dir))
        if os.path.isdir(CFG.media_dir) else 0,
        "browser_running": bool(engine.proc and engine.proc.poll() is None),
        "essential_cookies": list(ESSENTIAL_COOKIES),
        "base_url": f"{base}/v1" if base else "",
        "config": {"site": CFG.site_url, "cdp_port": CFG.cdp_port,
                   "image_timeout": CFG.image_timeout,
                   "video_timeout": CFG.video_timeout,
                   "host": CFG.host, "port": CFG.port,
                   "public_base": base},
    }


_INSPECT_STATE: dict[str, Any] = {"proc": None, "port": 0, "aid": None, "profile": None, "ts": 0.0}


def _is_cdp_port_alive(port: int) -> bool:
    if not port:
        return False
    import socket
    try:
        with socket.create_connection(("127.0.0.1", int(port)), timeout=0.25):
            return True
    except OSError:
        return False


def _close_cdp_browser(port: int):
    if not port:
        return
    try:
        import requests as _req
        from cdp import CDP
        with _req.Session() as session:
            session.trust_env = False
            ver = session.get(f"http://127.0.0.1:{int(port)}/json/version", timeout=0.8).json()
        ws = ver.get("webSocketDebuggerUrl")
        if ws:
            cdp = CDP(ws, timeout=2)
            try:
                cdp.send("Browser.close")
            finally:
                cdp.close()
    except Exception:
        pass


def _resolve_visible_browser() -> str:
    from config import _detect_chromium
    exe = (CFG.chromium or "").strip()
    if exe and (os.path.isfile(exe) or shutil.which(exe)):
        return exe
    detected = _detect_chromium()
    if detected and (os.path.isfile(detected) or shutil.which(detected)):
        CFG.chromium = detected
        return detected
    raise HTTPException(400, "未检测到可用的 Chrome 或 Edge 浏览器，请安装 Chrome/Edge 或在 pool/.env 中配置 MUSE2API_CHROMIUM 路径")


def _spawn_desktop_chrome(args: list[str], debug_port: int = 0):
    """在 Windows 桌面上可靠弹出可见浏览器窗口（优先通过 Explorer ShellExecute 在用户桌面弹出前台窗口，Popen 兜底，并校验 CDP 端口）。"""
    import subprocess
    if os.name == "nt":
        # 优先使用 Explorer Shell.Application.ShellExecute：即使后端 uvicorn 跑在后台/守护进程里，也能在用户交互桌面直接弹出可见前台窗口
        try:
            exe_ps = args[0].replace("'", "''")
            arg_ps = subprocess.list2cmdline(args[1:]).replace("'", "''")
            ps_cmd = (
                "$s = New-Object -ComObject Shell.Application; "
                f"$s.ShellExecute('{exe_ps}', '{arg_ps}', '', 'open', 1)"
            )
            subprocess.run(
                ["powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_cmd],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=6,
            )
            if debug_port:
                for _ in range(30):
                    if _is_cdp_port_alive(debug_port):
                        return None
                    time.sleep(0.15)
            else:
                return None
        except Exception:
            pass

        # Fallback: 直接 Popen + SW_SHOWNORMAL
        si = subprocess.STARTUPINFO()
        si.dwFlags = subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 1  # SW_SHOWNORMAL
        creation_flags = subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "DETACHED_PROCESS", 0)
        try:
            proc = subprocess.Popen(
                args,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                startupinfo=si,
                creationflags=creation_flags,
            )
            if debug_port:
                for _ in range(25):
                    if _is_cdp_port_alive(debug_port):
                        return proc
                    if proc.poll() is not None:
                        break
                    time.sleep(0.12)
                if proc.poll() is None:
                    proc.terminate()
            else:
                time.sleep(0.3)
                if proc.poll() is None:
                    return proc
        except Exception:
            pass
        if debug_port and not _is_cdp_port_alive(debug_port):
            raise HTTPException(500, f"浏览器窗口启动失败（{args[0]}），请检查是否被杀毒软件拦截或浏览器路径是否正确")
        return None
    return subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _close_inspect_window():
    proc = _INSPECT_STATE.get("proc")
    port = int(_INSPECT_STATE.get("port") or 0)
    profile = _INSPECT_STATE.get("profile")
    _INSPECT_STATE.update({"proc": None, "port": 0, "aid": None, "profile": None, "ts": 0.0})
    if port:
        _close_cdp_browser(port)
    if proc is not None:
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    if profile and os.path.isdir(profile):
        import shutil
        time.sleep(0.2)
        shutil.rmtree(profile, ignore_errors=True)


def _account_task_stats() -> dict[str, dict]:
    now_lt = time.localtime()
    day_start = int(time.mktime((now_lt.tm_year, now_lt.tm_mon, now_lt.tm_mday, 0, 0, 0,
                                 now_lt.tm_wday, now_lt.tm_yday, now_lt.tm_isdst)))
    by_acc: dict[str, dict] = {}
    for t in list(store.tasks.values()):
        aid = t.get("account")
        if not aid:
            continue
        rec = by_acc.setdefault(aid, {
            "total_calls": 0,
            "today_video_ok": 0, "today_video_fail": 0,
            "today_image_ok": 0, "today_image_fail": 0,
        })
        rec["total_calls"] += 1
        created = int(t.get("created_at") or 0)
        if created < day_start:
            continue
        kind = t.get("kind")
        st = t.get("status")
        if kind == "video":
            if st in ("completed", "succeeded", "success", "done"):
                rec["today_video_ok"] += 1
            elif st == "failed":
                rec["today_video_fail"] += 1
        elif kind == "image":
            if st in ("completed", "succeeded", "success", "done"):
                rec["today_image_ok"] += 1
            elif st == "failed":
                rec["today_image_fail"] += 1
    return by_acc


# ------------------------- 管理：账号池 -------------------------
@app.get("/admin/accounts")
def list_accounts(_=Depends(auth)):
    proc = _INSPECT_STATE.get("proc")
    port = int(_INSPECT_STATE.get("port") or 0)
    ts = float(_INSPECT_STATE.get("ts") or 0.0)
    if _INSPECT_STATE.get("aid"):
        if proc is not None and proc.poll() is not None:
            _close_inspect_window()
        elif proc is None and port and (time.time() - ts > 4.0) and not _is_cdp_port_alive(port):
            _close_inspect_window()
    t_stats = _account_task_stats()
    accounts = store.list_accounts()
    for a in accounts:
        st = t_stats.get(a["id"]) or {}
        v_ok = st.get("today_video_ok", 0)
        v_fail = st.get("today_video_fail", 0)
        i_ok = st.get("today_image_ok", 0)
        i_fail = st.get("today_image_fail", 0)
        today_total = v_ok + v_fail + i_ok + i_fail
        a["total_calls"] = max(int(a.get("used_count") or 0), st.get("total_calls", 0))
        a["today_video_ok"] = v_ok
        a["today_video_fail"] = v_fail
        a["today_image_ok"] = i_ok
        a["today_image_fail"] = i_fail
        a["today_rate"] = f"{round((v_ok + i_ok) * 100 / today_total)}%" if today_total > 0 else "—"
        if a["id"] == _POPUP_LOGIN_STATE.get("target"):
            a["note"] = _POPUP_LOGIN_STATE.get("message") or "请在新窗口登录原 Muse 账号，验证通过后自动恢复。"
    return {"accounts": accounts, "stats": store.stats(), "inspecting": _INSPECT_STATE.get("aid"),
            "relogin": _POPUP_LOGIN_STATE.get("target"), "login_active": bool(_POPUP_LOGIN_STATE.get("port"))}


def _backfill_missing_account_vm_ids() -> None:
    """为历史存量账号补齐 vm_id 唯一标识，确保旧账号重登时也能精准识别原地合并。"""
    for ex in list(store.accounts):
        if ex.get("vm_id") or not ex.get("cookies") or ex.get("ok") is False:
            continue
        try:
            px = _account_proxy(ex)
            info = engine.renew_session_http(
                ex["cookies"],
                ex.get("cookies_exp"),
                wake_vm=False,
                **({"proxy": px} if px else {}),
            )
            if info.get("vm_id"):
                store.update_account(
                    ex["id"],
                    vm_id=info["vm_id"],
                    cookies=info.get("cookies") or ex["cookies"],
                    cookies_exp=info.get("cookies_exp") or ex.get("cookies_exp"),
                )
        except Exception:
            pass


def _probe_cookies_identity(cookies: dict, cookies_exp: dict | None = None, proxy: dict | None = None) -> dict:
    """轻量调用 /api/session 校验新导入/登录 Cookie 并提取唯一 vm_id 与轮换后的正式 Cookie。"""
    eff_proxy = proxy
    if not eff_proxy:
        net = _load_net_settings()
        gp = (net.get("global_proxy") or "").strip()
        if gp:
            eff_proxy = {"server": gp}
    try:
        info = engine.renew_session_http(
            cookies,
            cookies_exp,
            wake_vm=False,
            **({"proxy": eff_proxy} if eff_proxy else {}),
        )
        # 已命中原卡时，不再串行校验其他历史账号。
        vm_ids = {info.get("vm_id"), info.get("replaced_vm_id")} - {None, ""}
        if not any(a.get("vm_id") in vm_ids for a in store.accounts):
            _backfill_missing_account_vm_ids()
        return {
            "ok": bool(info.get("ok")),
            "vm_id": info.get("vm_id") or "",
            "replaced_vm_id": info.get("replaced_vm_id") or "",
            "cookies": info.get("cookies") or cookies,
            "cookies_exp": info.get("cookies_exp") or cookies_exp,
        }
    except Exception:
        return {
            "ok": False,
            "vm_id": "",
            "replaced_vm_id": "",
            "cookies": cookies,
            "cookies_exp": cookies_exp,
        }


def _fast_popup_chrome_flags(cache_subdir: str) -> list[str]:
    """弹窗/查看浏览器加速参数：禁用 QUIC 代理超时回退、复用静态 JS 磁盘缓存（不共享 Cookie 目录）。"""
    cache_dir = os.path.join(CFG.data_dir, cache_subdir)
    os.makedirs(cache_dir, exist_ok=True)
    return [
        "--disable-quic",
        f"--disk-cache-dir={cache_dir}",
        "--disk-cache-size=536870912",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
        "--no-pings",
    ]


def _open_inspect_window(aid: str, target_url: str | None = None):
    acc = store.get_account(aid)
    if not acc:
        raise HTTPException(404, "账号不存在")
    _close_inspect_window()
    import subprocess
    import socket
    from cdp import CDP
    profile_dir = os.path.join(CFG.data_dir, f"inspect-{aid}-{int(time.time())}")
    os.makedirs(profile_dir, exist_ok=True)
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        debug_port = s.getsockname()[1]
    browser_exe = _resolve_visible_browser()
    args = [
        browser_exe,
        f"--user-data-dir={profile_dir}",
        f"--remote-debugging-port={debug_port}",
        "--new-window",
        "--window-size=1280,860",
        "--no-first-run",
        "--no-default-browser-check",
        *_fast_popup_chrome_flags("cache-inspect"),
        "about:blank",
    ]
    if acc.get("proxy") and acc["proxy"].get("server"):
        args.insert(-1, f"--proxy-server={acc['proxy']['server']}")
    else:
        net = _load_net_settings()
        if net.get("global_proxy"):
            args.insert(-1, f"--proxy-server={net['global_proxy']}")
    proc = _spawn_desktop_chrome(args, debug_port=debug_port)
    _INSPECT_STATE.update({"proc": proc, "port": debug_port, "aid": aid, "profile": profile_dir, "ts": time.time()})
    nav_url = target_url if (target_url and target_url.startswith("https://muse.ai/")) else "https://muse.ai/"
    try:
        import requests as _req
        for _ in range(60):
            time.sleep(0.2)
            try:
                tabs = _req.get(f"http://127.0.0.1:{debug_port}/json/list", timeout=1, proxies={"http": None, "https": None}).json()
                page_tab = next((t for t in tabs if t.get("type") == "page" and t.get("webSocketDebuggerUrl")), None)
                if not page_tab:
                    continue
                cdp = CDP(page_tab["webSocketDebuggerUrl"])
                try:
                    cdp.send("Network.enable")
                    cdp.send("Page.enable")
                    now_ts = time.time()
                    exps = acc.get("cookies_exp") or {}
                    for k, v in (acc.get("cookies") or {}).items():
                        if not v:
                            continue
                        try:
                            ev = float(exps.get(k) or 0)
                            exp_val = ev if ev > now_ts + 3600 else (now_ts + 7 * 86400)
                        except (TypeError, ValueError):
                            exp_val = now_ts + 7 * 86400
                        for dom in (".muse.ai", "muse.ai"):
                            item = {"name": str(k), "value": str(v), "path": "/", "secure": True, "expires": exp_val}
                            if str(k).startswith("__Host-"):
                                if dom == "muse.ai":
                                    item["url"] = "https://muse.ai/"
                                else:
                                    continue
                            else:
                                item["domain"] = dom
                            try:
                                cdp.send("Network.setCookie", item)
                            except Exception:
                                pass
                    cdp.send("Page.navigate", {"url": nav_url})
                    try:
                        cdp.send("Page.bringToFront")
                    except Exception:
                        pass
                finally:
                    cdp.close()
                break
            except Exception:
                continue
    except Exception:
        pass
    return {"ok": True, "id": aid, "url": nav_url}


@app.post("/admin/accounts/{aid}/inspect")
def inspect_account(aid: str, _=Depends(auth)):
    acc = store.get_account(aid)
    if acc and acc.get("ok") is False and acc.get("vm_id"):
        with _POPUP_LOCK:
            if _POPUP_LOGIN_STATE.get("port"):
                raise HTTPException(409, "已有登录窗口，请先完成或取消该次登录。")
            _start_popup_login({}, acc)
        return {"ok": True, "id": aid, "relogin": True}
    return _open_inspect_window(aid)


class MuseInspectRequest(BaseModel):
    task_id: str | None = None
    account_id: str | None = None
    thread_url: str | None = None


@app.post("/v1/muse/inspect")
def inspect_muse_from_canvas(req: MuseInspectRequest, _=Depends(auth)):
    """[Muse Studio] 从画布节点直接打开对应账号的 Muse 浏览器窗口查看实时进度与对话。"""
    aid = (req.account_id or "").strip()
    turl = (req.thread_url or "").strip()
    if req.task_id:
        t = store.get_task(req.task_id)
        if not t:
            raise HTTPException(404, "找不到这张卡片对应的任务")
        aid = t.get("account") or ""
        turl = t.get("thread_url") or ""
        turl = turl.split("?", 1)[0].split("#", 1)[0].rstrip("/")
        if not aid or not re.fullmatch(r"https://muse\.ai/thread/(?!new$)[\w-]+", turl):
            raise HTTPException(409, "该任务的 Muse 对话尚未就绪，请稍后再试")
    if not aid:
        enabled = [a for a in store.list_accounts() if a.get("enabled", True) and a.get("cookies")]
        if not enabled:
            raise HTTPException(400, "号池里没有可用账号")
        aid = enabled[0]["id"]
    return _open_inspect_window(aid, target_url=turl or None)


@app.post("/admin/accounts/inspect/close")
def close_inspect(_=Depends(auth)):
    _close_inspect_window()
    return {"ok": True}


@app.post("/admin/accounts")
def add_account(req: AccountRequest, _=Depends(auth)):
    proxy = req.proxy.configuration() if req.proxy else None
    added: list[dict] = []
    seen: list[dict] = []          # 本次导入的所有 cookie，用来检查核心项是否齐全
    merged_count = 0

    def _import_one(raw_ck: dict, lbl: str, ck_exp: dict | None = None):
        nonlocal merged_count
        probe = _probe_cookies_identity(raw_ck, ck_exp, proxy=proxy) if raw_ck.get("hatch_sess") else {}
        final_ck = probe.get("cookies") or raw_ck
        final_exp = probe.get("cookies_exp") if probe.get("cookies_exp") is not None else ck_exp
        acc, is_merged = store.upsert_account(
            final_ck,
            label=lbl,
            cookies_exp=final_exp,
            vm_id=probe.get("vm_id") or None,
            replaced_vm_id=probe.get("replaced_vm_id") or None,
        )
        if is_merged:
            merged_count += 1
        seen.append(final_ck)
        added.append({
            "id": acc["id"],
            "label": acc["label"],
            "merged": is_merged,
            "cookie_count": len(final_ck),
            "expires_at": acc.get("expires_at"),
        })

    if req.batch:
        for label, cookies in parse_batch(req.batch):
            _import_one(cookies, label)

    cookies = dict(req.cookies)
    if req.cookie_header:
        cookies.update(parse_cookie_text(req.cookie_header))
    if cookies:
        _import_one(cookies, req.label, ck_exp=req.expires)

    if not added:
        raise HTTPException(400, "未解析到任何 cookie，请检查格式")

    if proxy:
        for account in added:
            store.update_account(account["id"], proxy=proxy)

    # 只要有一个账号把核心 cookie 凑齐就算通过（批量时按整体判断）
    missing = [n for n in ESSENTIAL_COOKIES
               if not any(n in c for c in seen)]
    return {"added": added, "count": len(added),
            "merged_count": merged_count,
            "essential_missing": missing,
            "warning": (f"缺少核心 cookie：{', '.join(missing)}，该账号可能无法生成"
                        if missing else "")}


# One short-lived receipt per account; credentials are represented only by a hash.
_PROXY_TEST_RECEIPTS: dict[str, dict] = {}
_PROXY_TEST_RECEIPT_TTL = 300


def _proxy_test_identity(proxy: dict, cookies: dict | None) -> str:
    value = json.dumps({"proxy": proxy, "cookies": cookies or {}},
                       sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(value.encode()).hexdigest()


@app.patch("/admin/accounts/{aid}")
def patch_account(aid: str, req: AccountPatch, _=Depends(auth)):
    with ACCOUNT_POOL.cond:
        existing = store.get_account(aid)
        if not existing:
            raise HTTPException(404, "账号不存在")
        changes = {"label": req.label, "enabled": req.enabled}
        if "proxy" in req.model_fields_set:
            if aid in ACCOUNT_POOL.busy_accounts:
                raise HTTPException(409, "账号正在执行任务或检测，请稍后再修改代理")
            proxy = req.proxy.configuration(existing.get("proxy")) if req.proxy else {}
            if proxy != (existing.get("proxy") or {}):
                changes.update(proxy=proxy, synced_at=0, last_keepalive=0,
                               checked_at=0, proxy_status={}, ok=None,
                               note="代理已修改，请重新测试")
                receipt = _PROXY_TEST_RECEIPTS.get(aid)
                if (proxy and receipt and 0 <= time.monotonic() - receipt["at"] <= _PROXY_TEST_RECEIPT_TTL
                        and receipt["identity"] == _proxy_test_identity(proxy, existing.get("cookies"))):
                    changes["proxy_status"] = dict(receipt["result"])
                    changes["note"] = "代理配置已保存，账号浏览器状态待测试"
                engine._last_http_renew.pop(aid, None)
            _PROXY_TEST_RECEIPTS.pop(aid, None)
        acc = store.update_account(aid, **changes)
        return store.public_account(acc)


@app.post("/admin/accounts/{aid}/proxy/test")
def test_account_proxy(aid: str, req: ProxyTestRequest | None = None, _=Depends(auth)):
    import ipaddress
    import requests
    with _account_operation(aid) as acc:
        proxy = req.proxy.configuration(acc.get("proxy")) if req is not None else _account_proxy(acc)
        if not proxy:
            raise HTTPException(400, "请输入代理链接或先保存该账号的代理")
        identity = _proxy_test_identity(proxy, acc.get("cookies"))
        result = {"ok": False, "proxy_configured": True, "proxy_reachable": False,
                  "exit_ip": None, "session_ok": None, "workspace_status": None}
        try:
            # Fixed HTTPS endpoint receives no Muse cookies or proxy credentials.
            with request_proxy_context(proxy) as proxy_options, requests.Session() as session:
                session.trust_env = False
                response = session.get("https://api.ipify.org?format=json",
                                       timeout=(5, 10), allow_redirects=False,
                                       **proxy_options)
            if response.status_code != 200:
                raise MuseProxyError("代理出口检测未成功，请检查代理连接或认证")
            result["exit_ip"] = str(ipaddress.ip_address(response.json()["ip"]))
            result["proxy_reachable"] = True
            checked = engine.renew_session_http(acc.get("cookies") or {}, acc.get("cookies_exp"),
                                                wake_vm=False, proxy=proxy)
            result.update(ok=True, session_ok=True, workspace_status=checked.get("status"),
                          message="代理出口与 Muse 会话检查通过；生成能力请使用账号测试和实际任务验证")
        except MuseAuthError:
            result.update(session_ok=False, message="代理可连接，但 Muse 会话认证失败，请重新导入 Cookie")
        except MuseProxyError as exc:
            result["message"] = str(exc)
        except MuseSessionUnavailable as exc:
            _persist_session_cookies(aid, exc.cookies, exc.cookies_exp)
            result.update(session_ok=False, message=str(exc))
        except MuseGenerationError as exc:
            result.update(session_ok=False, message=str(exc))
        except (requests.RequestException, ValueError, KeyError, TypeError):
            result["message"] = "代理出口检测失败，请检查代理地址、认证和网络"
        recorded = {**result, "checked_at": int(time.time())}
        tested_saved = False
        with ACCOUNT_POOL.cond:
            current = store.get_account(aid)
            if current and identity == _proxy_test_identity(proxy, current.get("cookies")):
                # Unsaved routes stay only in memory; saving the exact configuration may adopt this proof.
                _PROXY_TEST_RECEIPTS[aid] = {"identity": identity, "at": time.monotonic(),
                                           "result": dict(recorded)}
                tested_saved = proxy == _account_proxy(current)
                if tested_saved:
                    store.update_account(aid, proxy_status=dict(recorded))
        result["tested_saved_proxy"] = tested_saved
        return result


@app.delete("/admin/accounts/{aid}")
def del_account(aid: str, _=Depends(auth)):
    ok = store.delete_account(aid)
    if not ok:
        raise HTTPException(404, "账号不存在")
    with ACCOUNT_POOL.cond:
        _PROXY_TEST_RECEIPTS.pop(aid, None)
    return {"deleted": True, "id": aid}


@app.post("/admin/accounts/{aid}/test")
async def test_account(aid: str, _=Depends(auth)):
    """真实打开 muse.ai 验证该账号 cookie 是否仍可登录。"""
    if _POPUP_LOGIN_STATE.get("target") == aid:
        return {"ok": False, "message": "正在等待原账号登录验证，无需重复测试。"}
    acc = store.get_account(aid)
    if not acc:
        raise HTTPException(404, "账号不存在")
    if not acc.get("cookies"):
        raise HTTPException(400, "该账号没有 cookie")

    def _probe():
        with GEN_LOCK, _account_operation(aid) as acc:
            try:
                engine.start()
                engine.refresh(acc["cookies"], acc.get("cookies_exp"), account_id=aid)
                synced = _sync_cookies(aid)
                quota = None
                quota_error = None
                try:  # Session validity and quota readability are independent results.
                    quota = engine.quota(acc["cookies"],
                                         acc.get("cookies_exp"), account_id=aid)
                    if quota.get("found"):
                        quota["checked_at"] = int(time.time())
                        store.update_account(aid, quota=quota)
                    else:
                        quota_error = "额度面板未读到有效数据；旧缓存未覆盖"
                        quota = None
                except Exception as exc:  # noqa: BLE001
                    quota_error = f"{type(exc).__name__}；额度缓存未更新"
                store.mark(aid, True, "会话有效" + ("；额度读取失败" if quota_error else ""))
                return {"ok": True, "message": "会话有效，可正常生成",
                        "synced": synced, "quota": quota,
                        "quota_error": quota_error}
            except MuseAuthError as exc:
                store.mark(aid, False, str(exc)[:200])
                return {"ok": False, "message": str(exc)[:200]}
            except Exception as exc:  # noqa: BLE001
                store.touch_keepalive(aid, None, f"测试未确认（保留账号状态）: {str(exc)[:200]}")
                return {"ok": False, "message": str(exc)[:200]}

    res = await asyncio.to_thread(_probe)
    if not res["ok"]:
        return JSONResponse(res, status_code=200)
    return res


@app.post("/admin/accounts/{aid}/relogin")
async def relogin_account(aid: str, _=Depends(auth)):
    return await test_account(aid, _)


@app.post("/admin/accounts/{aid}/cookies")
def update_cookies(aid: str, payload: dict = Body(...), _=Depends(auth)):
    """更新某个账号的 cookie（用于会话过期后补新 cookie）。"""
    cookies = dict(payload.get("cookies") or {})
    if payload.get("cookie_header"):
        cookies.update(parse_cookie_text(payload["cookie_header"]))
    if not cookies:
        raise HTTPException(400, "未解析到 cookie")
    exp = {k: int(v) for k, v in (payload.get("expires") or {}).items()
           if _pos(v)}
    # 补入的是「全新会话」的 cookie，有效期估算锚点必须重置到当下，
    # 否则会沿用旧会话的锚点，把剩余天数算少。
    acc = store.update_account(aid, cookies=cookies, ok=None,
                               note="已更新 cookie",
                               expiry_anchor=int(time.time()),
                               cookies_exp=exp or None)
    if not acc:
        raise HTTPException(404, "账号不存在")
    return {"ok": True, "id": aid, "cookie_count": len(cookies),
            "expires_at": acc.get("expires_at")}


# ---------------------------------------------------------------------------
# 2. 弹窗登录加号 / 3. 出口 IP 与网络设置 / 4. 并发设置 / 6. 诊断导出 / 7. 读取账号身份
# ---------------------------------------------------------------------------
_NET_SETTINGS_FILE = os.path.join(CFG.data_dir, "network_settings.json")
_EXIT_IP_CACHE: dict = {"data": None, "ts": 0.0}
_POPUP_LOGIN_STATE: dict = {"proc": None, "port": 0, "profile": "", "label": "", "done": False}
_POPUP_LOCK = threading.Lock()


def _load_net_settings() -> dict:
    defaults = {"global_proxy": "", "cn_ip_policy": "warn", "per_account_concurrency": 1}
    try:
        if os.path.exists(_NET_SETTINGS_FILE):
            with open(_NET_SETTINGS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                defaults.update({k: data[k] for k in defaults if k in data})
    except Exception:
        pass
    defaults["per_account_concurrency"] = max(1, min(5, int(defaults.get("per_account_concurrency") or 1)))
    return defaults


def _sync_concurrency_limits(per_acc: int | None = None):
    if per_acc is None:
        per_acc = _load_net_settings().get("per_account_concurrency", 1)
    per_acc = max(1, min(5, int(per_acc or 1)))
    ACCOUNT_POOL.set_max_per_account(per_acc)
    live_count = max(1, len([a for a in store.accounts if a.get("enabled", True) and a.get("cookies")]))
    GEN_LOCK.set_limit(live_count * per_acc)


_sync_concurrency_limits()


def _save_net_settings(data: dict) -> dict:
    cur = _load_net_settings()
    if "global_proxy" in data:
        cur["global_proxy"] = str(data["global_proxy"] or "").strip()
    if data.get("cn_ip_policy") in ("warn", "block"):
        cur["cn_ip_policy"] = data["cn_ip_policy"]
    if "per_account_concurrency" in data:
        cur["per_account_concurrency"] = max(1, min(5, int(data["per_account_concurrency"] or 1)))
    os.makedirs(CFG.data_dir, exist_ok=True)
    with open(_NET_SETTINGS_FILE, "w", encoding="utf-8") as f:
        json.dump(cur, f, ensure_ascii=False, indent=2)
    _sync_concurrency_limits(cur["per_account_concurrency"])
    return cur


def _close_popup_login():
    import shutil
    _POPUP_LOGIN_STATE.pop("target", None)
    _POPUP_LOGIN_STATE.pop("message", None)
    proc = _POPUP_LOGIN_STATE.get("proc")
    port = int(_POPUP_LOGIN_STATE.get("port") or 0)
    if port:
        _close_cdp_browser(port)
    if proc is not None:
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    prof = _POPUP_LOGIN_STATE.get("profile")
    if prof and os.path.isdir(prof):
        time.sleep(0.2)
        shutil.rmtree(prof, ignore_errors=True)
    _POPUP_LOGIN_STATE.update({"proc": None, "port": 0, "profile": "", "label": "", "done": False, "ts": 0.0})


@app.get("/admin/network/settings")
def get_network_settings(_=Depends(auth)):
    s = _load_net_settings()
    return {**s, "chrome_path": CFG.chromium}


@app.post("/admin/network/settings")
def update_network_settings(payload: dict = Body(default={}), _=Depends(auth)):
    saved = _save_net_settings(payload)
    _EXIT_IP_CACHE["ts"] = 0.0
    return {"ok": True, **saved, "chrome_path": CFG.chromium}


@app.get("/admin/network/exit_ip")
def check_exit_ip(force: int = 0, _=Depends(auth)):
    now = time.time()
    if not force and _EXIT_IP_CACHE.get("data") and now - float(_EXIT_IP_CACHE.get("ts") or 0) < 300:
        return _EXIT_IP_CACHE["data"]
    settings = _load_net_settings()
    proxy = settings.get("global_proxy") or ""
    proxies = {"http": proxy, "https": proxy} if proxy else None
    try:
        import requests as _req
        r = _req.get("http://ip-api.com/json/?fields=status,country,countryCode,query", proxies=proxies, timeout=6)
        j = r.json() if r.ok else {}
        ip = j.get("query") or ""
        cc = (j.get("countryCode") or "").upper()
        country = j.get("country") or cc or "未知"
        if not ip:
            r2 = _req.get("https://api.ipify.org?format=json", proxies=proxies, timeout=6)
            ip = (r2.json() or {}).get("ip") or "未知"
        data = {
            "ok": True,
            "ip": ip,
            "country_code": cc,
            "country": country,
            "is_cn": cc == "CN",
            "checked_at": int(now),
        }
        _EXIT_IP_CACHE["data"] = data
        _EXIT_IP_CACHE["ts"] = now
        return data
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "ip": "检测失败", "country_code": "", "country": str(exc)[:60], "is_cn": False, "checked_at": int(now)}


@app.get("/admin/diagnostics")
def export_diagnostics(_=Depends(auth)):
    accounts = store.list_accounts()
    tasks = store.list_tasks(limit=30) if hasattr(store, "list_tasks") else []
    net = _load_net_settings()
    exit_info = _EXIT_IP_CACHE.get("data") or {}
    recent_fails = [f"{t.get('kind','-')} | {t.get('account_id','-')} | {str(t.get('error') or '')[:80]}" for t in tasks if t.get("status") == "failed"][:5]
    lines = [
        "=== Muse Studio 号池诊断信息（已脱敏）===",
        f"时间: {time.strftime('%Y-%m-%d %H:%M:%S')}",
        f"Chrome: {CFG.chromium}",
        f"出口 IP: {exit_info.get('ip', '未检测')} ({exit_info.get('country_code', '-')})",
        f"大陆 IP 策略: {net.get('cn_ip_policy', 'warn')} | 单账号并发: {net.get('per_account_concurrency', 1)}",
        f"账号总数: {len(accounts)} | 可用: {sum(1 for a in accounts if a.get('enabled', True) and a.get('ok') is not False)}",
        "账号列表(脱敏):",
        *[f"  - {a.get('id')} ({a.get('label') or '-'}) | ok={a.get('ok')} | cookies={a.get('cookie_count')}" for a in accounts],
        "最近失败任务:" if recent_fails else "最近失败任务: 无",
        *[f"  - {x}" for x in recent_fails],
    ]
    return {"ok": True, "text": "\n".join(lines)}


@app.post("/admin/accounts/popup_login/start")
def popup_login_start(payload: dict = Body(default={}), _=Depends(auth)):
    with _POPUP_LOCK:
        if _POPUP_LOGIN_STATE.get("port"):
            raise HTTPException(409, "已有登录窗口，请先完成或取消该次登录。")
        return _start_popup_login(payload)


def _start_popup_login(payload, account=None):
    _close_popup_login()
    import socket
    browser_exe = _resolve_visible_browser()
    args = [
        "--new-window",
        "--window-size=1120,820",
        "--no-first-run",
        "--no-default-browser-check",
        *_fast_popup_chrome_flags("cache-popup-login"),
        "https://muse.ai/",
    ]
    net = _load_net_settings()
    server = ((account or {}).get("proxy") or {}).get("server") or net.get("global_proxy")
    if server:
        args.insert(-1, f"--proxy-server={server}")

    def launch(exe):
        # 首选浏览器可能延迟启动，备用浏览器必须使用不同的目录和端口。
        profile = os.path.join(CFG.data_dir, f"popup-login-{uuid.uuid4().hex[:12]}")
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        cmd = [exe, f"--user-data-dir={profile}", f"--remote-debugging-port={port}", *args]
        return _spawn_desktop_chrome(cmd, debug_port=port), port, profile

    try:
        proc, debug_port, profile_dir = launch(browser_exe)
    except HTTPException:
        from config import _detect_chromium
        other = _detect_chromium(exclude=shutil.which(browser_exe) or browser_exe)
        if not other:
            raise
        proc, debug_port, profile_dir = launch(other)
    if account:
        _POPUP_LOGIN_STATE["target"] = account["id"]
    _POPUP_LOGIN_STATE.update({"proc": proc, "port": debug_port, "profile": profile_dir, "label": str(payload.get("label") or "").strip(), "done": False, "ts": time.time(), "focused": False})
    _POPUP_LOGIN_STATE["result"] = {"status": "waiting"}
    threading.Thread(target=_watch_popup_login, args=(profile_dir,), daemon=True).start()
    return {"ok": True, "port": debug_port}


@app.get("/admin/accounts/popup_login/status")
def popup_login_status(_=Depends(auth)):
    return _POPUP_LOGIN_STATE.get("result", {"status": "idle"})


def _watch_popup_login(profile):
    # 检测由号池驱动，切换标签页、网页定时器被节流都不影响验证。
    while True:
        with _POPUP_LOCK:
            if _POPUP_LOGIN_STATE.get("profile") != profile:
                return
            result = _poll_popup_login()
            _POPUP_LOGIN_STATE["result"] = result
            if result["status"] != "waiting":
                return
            if result.get("error"):
                _POPUP_LOGIN_STATE["message"] = "尚未通过 Muse 会话验证，正在重试。请确认登录完成或取消后重试。"
        time.sleep(3 if result.get("error") else 0.6)


def _restore_account(aid, account, probe):
    if not probe.get("ok") or not probe.get("vm_id") or not probe.get("cookies"):
        return "waiting"
    original = account.get("vm_id")
    if not original or original not in (probe["vm_id"], probe.get("replaced_vm_id")):
        store.update_account(aid, note="登录账号与原账号不符，未替换。请点打开查看，登录原账号。")
        return "mismatch"
    now = int(time.time())
    store.update_account(aid, cookies=probe["cookies"], cookies_exp=probe.get("cookies_exp") or {},
                         vm_id=probe["vm_id"], ok=True, expiry_anchor=now, synced_at=now,
                         checked_at=now, note="重新登录验证通过，会话已更新")
    return "done"


def _login_notice(cdp, text):
    """只在 Muse 页面显示本机工作台提示，不接收点击或键盘输入。"""
    try:
        cdp.js("""(() => {
            if (location.origin !== 'https://muse.ai' || !document.body) return;
            let bar = document.getElementById('muse-studio-login-notice');
            if (!bar) {
                bar = document.createElement('div');
                bar.id = 'muse-studio-login-notice';
                bar.setAttribute('role','status');
                bar.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;max-width:90vw;width:max-content;padding:9px 16px;background:#19243b;color:#fff;border:1px solid #f9bc55;border-radius:12px;font:600 14px/1.5 system-ui;text-align:center;box-shadow:0 4px 16px #0003';
                document.body.append(bar);
            }
            const message = 'Muse Studio · ' + """ + json.dumps(text) + """;
            if (bar.textContent !== message) bar.textContent = message;
        })()""", timeout=1)
    except Exception:
        pass  # 登录跳转时页面可能正在替换


def _poll_popup_login():
    proc = _POPUP_LOGIN_STATE.get("proc")
    port = int(_POPUP_LOGIN_STATE.get("port") or 0)
    ts = float(_POPUP_LOGIN_STATE.get("ts") or 0.0)
    if not port:
        return {"status": "idle"}
    if proc is not None and proc.poll() is not None:
        _close_popup_login()
        return {"status": "closed"}
    if proc is None and (time.time() - ts > 4.0) and not _is_cdp_port_alive(port):
        _close_popup_login()
        return {"status": "closed"}
    cdp = None
    try:
        import requests as _req
        from cdp import CDP
        with _req.Session() as session:
            session.trust_env = False
            tabs = session.get(f"http://127.0.0.1:{port}/json/list", timeout=1).json()
        page_tab = next((t for t in tabs if t.get("type") == "page" and "muse.ai" in (t.get("url") or "") and t.get("webSocketDebuggerUrl")), None) or next((t for t in tabs if t.get("type") == "page" and t.get("webSocketDebuggerUrl")), None)
        if not page_tab:
            return {"status": "waiting", "error": True}
        cdp = CDP(page_tab["webSocketDebuggerUrl"], timeout=6.0)
        if not _POPUP_LOGIN_STATE.get("focused"):
            cdp.send("Page.bringToFront")
            _POPUP_LOGIN_STATE["focused"] = True
        res = cdp.send("Network.getAllCookies")
        raw_cookies = [c for c in ((res.get("result") or {}).get("cookies") or []) if "muse.ai" in (c.get("domain") or "")]
        cookies = {c["name"]: c["value"] for c in raw_cookies if c.get("name") and c.get("value") and c["name"] != "hatch_native_auth_temp"}
        exp = {c["name"]: int(c["expires"]) for c in raw_cookies if c.get("name") and c.get("expires") and float(c["expires"]) > 0}
        has_temp_auth = any(c.get("name") == "hatch_native_auth_temp" and c.get("value") for c in raw_cookies)
        # 只要拿到正式 hatch_sess（且已完成跳转拿到 hatch_vml/hatch_gw 或不再处于临时登录态），立即走轻量 /api/session 校验，无需干等 20MB 前端聊天框渲染
        has_real_session = bool(cookies.get("hatch_sess")) and (bool(cookies.get("hatch_vml") or cookies.get("hatch_gw")) or not has_temp_auth)
        if not has_real_session:
            _login_notice(cdp, "登录后请勿关窗，验证成功后窗口会自动关闭")
            return {"status": "waiting"}
        _POPUP_LOGIN_STATE["result"] = {"status": "verifying"}
        _login_notice(cdp, "正在验证账号，请勿关窗，验证成功后自动关闭")
        target = _POPUP_LOGIN_STATE.get("target")
        if target:
            cdp.close()
            cdp = None
            with _account_operation(target) as account:
                probe = engine.renew_session_http(cookies, exp, wake_vm=False, proxy=_account_proxy(account))
                status = _restore_account(target, account, probe)
            if status != "waiting":
                _close_popup_login()
            return {"status": status, "error": status == "waiting", "merged": status == "done", "id": target}
        probe = _probe_cookies_identity(cookies, exp)
        if not probe.get("ok") or not probe.get("vm_id"):
            _login_notice(cdp, "尚未验证通过，正在重试。请勿关窗，可在号池取消")
            return {"status": "waiting", "error": True}
        label = _POPUP_LOGIN_STATE.get("label") or ""
        email, workspace_id = "", ""
        try:
            info = cdp.js("""(() => {
                const text = document.body ? document.body.innerText : '';
                const m = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/);
                const ws = (location.pathname.match(/\\/workspace\\/([a-zA-Z0-9_-]+)/) || [])[1] || '';
                return { email: m ? m[0] : '', ws };
            })()""", timeout=2.0) or {}
            email = info.get("email") or ""
            workspace_id = info.get("ws") or ""
        except Exception:
            pass
        cdp.close()
        cdp = None
        final_cookies = probe.get("cookies") or cookies
        final_exp = probe.get("cookies_exp") or exp or None
        acc, is_merged = store.upsert_account(
            final_cookies,
            label=label,
            cookies_exp=final_exp,
            vm_id=probe.get("vm_id") or None,
            replaced_vm_id=probe.get("replaced_vm_id") or None,
            email=email or None,
            workspace_id=workspace_id or None,
            nickname=(label or (email.split("@")[0] if email else "")) or None,
        )
        _close_popup_login()
        return {"status": "done", "id": acc["id"], "label": acc.get("label"), "merged": is_merged}
    except Exception:
        return {"status": "waiting", "error": True}
    finally:
        if cdp is not None:
            cdp.close()


@app.post("/admin/accounts/popup_login/cancel")
def popup_login_cancel(_=Depends(auth)):
    with _POPUP_LOCK:
        if not _POPUP_LOGIN_STATE.get("port"):
            return popup_login_status()
        _close_popup_login()
        _POPUP_LOGIN_STATE["result"] = {"status": "closed"}
    return {"ok": True}


@app.post("/admin/accounts/{aid}/read_profile")
async def read_account_profile(aid: str, _=Depends(auth)):
    acc = store.get_account(aid)
    if not acc:
        raise HTTPException(404, "账号不存在")
    if not acc.get("cookies"):
        raise HTTPException(400, "该账号没有 cookie")

    def _read():
        with GEN_LOCK, _account_operation(aid) as cur_acc:
            engine.start()
            engine.refresh(cur_acc["cookies"], cur_acc.get("cookies_exp"), account_id=aid)
            info = engine.page.js("""(() => {
                const text = document.body ? document.body.innerText : '';
                const em = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/);
                const ws = (location.pathname.match(/\\/workspace\\/([a-zA-Z0-9_-]+)/) || [])[1] || '';
                return { email: em ? em[0] : '', workspace_id: ws };
            })()""") or {}
            email = info.get("email") or ""
            ws = info.get("workspace_id") or ""
            nickname = email.split("@")[0] if email else (cur_acc.get("nickname") or "")
            patch = {}
            if email:
                patch["email"] = email
            if ws:
                patch["workspace_id"] = ws
            if nickname:
                patch["nickname"] = nickname
            if patch:
                store.update_account(aid, **patch)
            return {"ok": True, "email": email, "workspace_id": ws, "nickname": nickname}

    try:
        return await asyncio.to_thread(_read)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "message": str(exc)[:160]}


@app.post("/admin/relogin")
def relogin(_=Depends(auth)):
    acc = store.pick_account(rotate=True)
    if not acc:
        raise HTTPException(400, "没有可用账号")
    try:
        with GEN_LOCK, _account_operation(acc["id"]) as selected:
            engine.start()
            engine.refresh(selected["cookies"], selected.get("cookies_exp"), account_id=selected["id"])
            return {"ok": True, "account": selected["id"]}
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=502)


# ------------------------- 管理：额度 -------------------------
@app.post("/admin/accounts/{aid}/quota")
async def query_quota(aid: str, _=Depends(auth)):
    """打开 muse.ai 的 Settings 面板读该账号的额度（实时），并缓存到账号记录。

    返回例：{"plan":"Free plan","weekly_reset":"Sep 30",
             "weekly_used_pct":1,"extra_left":"2B tokens left",
             "extra_used_pct":0,"extra_expires":"never"}
    """
    acc = store.get_account(aid)
    if not acc:
        raise HTTPException(404, "账号不存在")
    if not acc.get("cookies"):
        raise HTTPException(400, "该账号没有 cookie")

    def _probe():
        with GEN_LOCK, _account_operation(aid) as acc:
            engine.start()
            q = engine.quota(acc["cookies"], acc.get("cookies_exp"), account_id=aid)
            if not q.get("found"):
                raise MuseGenerationError("额度面板未读到有效数据；旧缓存未覆盖")
            q["checked_at"] = int(time.time())
            store.update_account(aid, quota=q)
            return q

    try:
        return await asyncio.to_thread(_probe)
    except HTTPException:
        raise
    except MuseAuthError as exc:
        store.mark(aid, False, str(exc)[:200])
        raise HTTPException(401, str(exc)) from exc
    except MuseGenerationError as exc:
        raise HTTPException(502, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"额度查询失败: {exc}") from exc


@app.post("/admin/quota")
async def query_any_quota(_=Depends(auth)):
    """用当前最久未用的可用账号查一次额度（同池账号共享同一 muse.ai 计划的
    通常只有一人使用时够用；多账号时建议按账号查）。"""
    acc = store.pick_account(rotate=True)
    if not acc:
        raise HTTPException(400, "没有可用账号")
    return await query_quota(acc["id"], _)


# ------------------------- 管理：接入信息 / API Key -------------------------
def _public_base() -> str:
    return (CFG.public_base or "").rstrip("/")


@app.get("/admin/apikey")
def get_apikey(_=Depends(auth)):
    base = _public_base()
    base_url = f"{base}/v1" if base else ""
    return {"api_key": CFG.api_key, "base_url": base_url,
            "models_url": f"{base}/v1/models" if base else "",
            "media_url": f"{base}/v1/media/{{name}}" if base else "/v1/media/{name}"}


@app.post("/admin/apikey/rotate")
def rotate_apikey(_=Depends(auth)):
    """生成新的 API Key，写入 .env 并立即生效（不用重启）。"""
    import secrets
    new_key = "m2a_" + secrets.token_hex(24)
    old = CFG.api_key
    CFG.api_key = new_key
    _persist_env("MUSE2API_KEY", new_key)
    return {"ok": True, "api_key": new_key, "previous": old,
            "message": "已生成新 Key 并立即生效；旧 Key 已失效，请更新下游项目"}


def _persist_env(key: str, value: str):
    """把配置写回 .env（保留其它行，原子替换）。"""
    path = os.path.join(CFG.base_dir, ".env")
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except OSError:
        lines = []
    found = False
    for i, ln in enumerate(lines):
        if ln.strip().startswith(key + "="):
            lines[i] = f"{key}={value}"
            found = True
    if not found:
        lines.append(f"{key}={value}")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(lines).strip() + "\n")
    os.replace(tmp, path)


# ------------------------- 管理：Cookie 获取 -------------------------
@app.get("/admin/cookie-helper")
def cookie_helper(download: int = 0):
    """返回本机取 cookie 的助手脚本（进阶方式，需要装 Python）。"""
    p = os.path.join(BASE_DIR, "tools", "get_muse_cookie.py")
    if not os.path.isfile(p):
        raise HTTPException(404, "助手脚本缺失")
    headers = {}
    if download:
        headers["Content-Disposition"] = 'attachment; filename="get_muse_cookie.py"'
    return FileResponse(p, media_type="text/x-python", headers=headers)


@app.get("/admin/extension")
def extension_zip():
    """把浏览器扩展打包成 zip 返回（推荐方式，零命令行）。

    用户下载后解压 → chrome://extensions 开发者模式加载 → 点一下就导入 cookie。
    """
    src = os.path.join(BASE_DIR, "extension")
    if not os.path.isdir(src):
        raise HTTPException(404, "扩展目录缺失")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for root, dirs, names in os.walk(src):
            dirs.sort()
            for name in sorted(names):
                p = os.path.join(root, name)
                relative_path = os.path.relpath(p, src).replace(os.sep, "/")
                z.write(p, f"muse-studio-extension/{relative_path}")
    buf.seek(0)
    return Response(
        content=buf.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition":
                 'attachment; filename="muse-studio-extension.zip"',
                 "Cache-Control": "no-store"})


@app.get("/admin/extension/files")
def extension_files():
    """列出扩展目录内容（前端展示用）。"""
    src = os.path.join(BASE_DIR, "extension")
    if not os.path.isdir(src):
        raise HTTPException(404, "扩展目录缺失")
    files = []
    for root, dirs, names in os.walk(src):
        dirs.sort()
        for name in sorted(names):
            p = os.path.join(root, name)
            files.append(os.path.relpath(p, src).replace(os.sep, "/"))
    return {"files": sorted(files)}


# ------------------------- 管理：任务 / 媒体 -------------------------
@app.get("/admin/tasks")
def admin_tasks(limit: int = 50, _=Depends(auth)):
    return {"tasks": store.list_tasks(limit)}


@app.delete("/admin/tasks/{tid}")
def del_task(tid: str, _=Depends(auth)):
    if not store.delete_task(tid):
        raise HTTPException(404, "任务不存在")
    return {"deleted": True}


@app.post("/admin/tasks/clear")
def clear_tasks(payload: dict = Body(default={}), _=Depends(auth)):
    return {"removed": store.clear_tasks(int(payload.get("keep") or 0))}


@app.get("/admin/media")
def admin_media(_=Depends(auth)):
    d = CFG.media_dir
    items = []
    if os.path.isdir(d):
        for name in os.listdir(d):
            p = os.path.join(d, name)
            if not os.path.isfile(p):
                continue
            ext = os.path.splitext(name)[1].lower()
            stat = os.stat(p)
            is_video = ext in VIDEO_FORMATS
            item = {"name": name, "url": media_url(name), "bytes": stat.st_size,
                    "mtime": int(stat.st_mtime), "kind": "video" if is_video else "image"}
            if is_video:
                from urllib.parse import quote
                item["thumbnail_url"] = f"/v1/media/{quote(name, safe='')}/thumbnail?v={source_version(stat)}"
            items.append(item)
    items.sort(key=lambda x: x["mtime"], reverse=True)
    return {"media": items, "count": len(items)}


@app.post("/admin/media/delete")
def delete_media(payload: dict = Body(default={}), _=Depends(auth)):
    names = payload.get("names", [])
    if isinstance(names, str):
        names = [names]
    if not isinstance(names, list):
        raise HTTPException(400, "names 必须是文件名数组")
    d = CFG.media_dir
    removed = 0
    errors = []
    for name in names:
        if not isinstance(name, str) or "/" in name or "\\" in name or ".." in name:
            errors.append(f"非法文件名: {name}")
            continue
        p = os.path.join(d, name)
        if os.path.isfile(p):
            try:
                os.remove(p)
                _clear_media_thumbnail(name)
                removed += 1
            except OSError as e:
                errors.append(f"{name}: {str(e)}")
    return {"removed": removed, "errors": errors}


@app.delete("/admin/media/{name}")
def delete_single_media(name: str, _=Depends(auth)):
    if "/" in name or "\\" in name or ".." in name:
        raise HTTPException(400, "非法文件名")
    p = os.path.join(CFG.media_dir, name)
    if not os.path.isfile(p):
        raise HTTPException(404, "文件不存在")
    try:
        os.remove(p)
        _clear_media_thumbnail(name)
        return {"status": "ok", "deleted": name}
    except OSError as e:
        raise HTTPException(500, f"删除失败: {e}")


# ------------------------- 前端页面 -------------------------
def _admin_html() -> str:
    p = os.path.join(BASE_DIR, "admin.html")
    try:
        with open(p, encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ("<!doctype html><meta charset=utf-8><body style='background:#0b0f19;"
                "color:#e6e8ee;font-family:system-ui;padding:40px'>"
                "<h2>muse2api</h2><p>管理页面文件 admin.html 缺失。</p>"
                "<p>接口可用：<code>/v1/images/generations</code>、"
                "<code>/v1/videos</code></p></body>")


@app.get("/", response_class=HTMLResponse)
def index():
    return HTMLResponse(_admin_html(), headers={"Cache-Control": "no-store, no-cache, must-revalidate", "Pragma": "no-cache"})


@app.get("/admin", response_class=HTMLResponse)
def admin_page():
    return HTMLResponse(_admin_html(), headers={"Cache-Control": "no-store, no-cache, must-revalidate", "Pragma": "no-cache"})



# ------------------------- 账号自动保活与静默续期 -------------------------
KEEPALIVE_LOCK = asyncio.Lock()
KEEPALIVE_STATE = {
    "running": False,
    "last_run": None,
    "last_result": None,
    "next_run": None,
}


def _probe_account_sync(aid: str, check_quota: bool = False) -> dict:
    """Verify the upstream session through this account's saved route."""
    try:
        with _account_operation(aid) as acc:
            if not acc.get("cookies"):
                return {"ok": False, "id": aid, "label": acc.get("label", aid), "error": "账号无有效 cookie"}
            res = engine.renew_session_http(acc["cookies"], acc.get("cookies_exp"), wake_vm=True,
                                            **({"proxy": _account_proxy(acc)} if _account_proxy(acc) else {}))
            store.update_account(
                aid,
                cookies=res["cookies"],
                cookies_exp=res["cookies_exp"],
                ok=True if res.get("ok") else False,
                synced_at=int(time.time()),
            )
            vm_state = res.get("vm_state") or "RUNNING"
            store.touch_keepalive(aid, True, f"会话有效 · 自动保活 (VM: {vm_state})")
            quota = acc.get("quota")
            if check_quota and GEN_LOCK.acquire(blocking=False):
                try:
                    engine.start()
                    quota = engine.quota(res["cookies"], res["cookies_exp"],
                                         account_id=aid)
                    if not quota.get("found"):
                        raise MuseGenerationError("额度面板未读到有效数据；旧缓存未覆盖")
                    quota["checked_at"] = int(time.time())
                    store.update_account(aid, quota=quota)
                except Exception as qe:  # noqa: BLE001
                    log.warning("读取账号 %s 额度失败: %s", aid, qe)
                finally:
                    GEN_LOCK.release()
            updated = store.get_account(aid) or {}
            return {
                "ok": True,
                "id": aid,
                "label": acc.get("label", aid),
                "vm_id": res.get("vm_id"),
                "vm_state": vm_state,
                "wake_ok": res.get("wake_ok"),
                "expires_at": updated.get("expires_at"),
                "quota": quota,
            }
    except HTTPException as exc:
        return {"ok": False, "id": aid, "busy": exc.status_code == 409, "error": str(exc.detail)}
    except MuseAuthError as exc:
        store.touch_keepalive(aid, False, f"保活认证失败: {str(exc)[:200]}")
        return {"ok": False, "id": aid, "error": str(exc)}
    except MuseSessionUnavailable as exc:
        _persist_session_cookies(aid, exc.cookies, exc.cookies_exp)
        store.touch_keepalive(aid, None, f"保活未确认（保留账号状态）: {str(exc)[:200]}")
        return {"ok": False, "id": aid, "error": str(exc), "cookies_rotated": exc.rotated}
    except Exception as exc:
        store.touch_keepalive(aid, None, f"保活未确认（保留账号状态）: {str(exc)[:200]}")
        return {"ok": False, "id": aid, "error": str(exc)}


async def run_keepalive_all(force: bool = False) -> dict:
    """执行账号保活：force=True 时强制刷新所有启用账号，否则刷新临期/未检账号并保持 VM 热备。"""
    async with KEEPALIVE_LOCK:
        now = int(time.time())
        KEEPALIVE_STATE["running"] = True
        KEEPALIVE_STATE["last_run"] = now
        results = []
        skipped = []

        try:
            include_disabled = getattr(CFG, "keepalive_disabled_accounts", False)
            accounts = [a for a in store.list_accounts() if include_disabled or a.get("enabled", True)]
            for a in accounts:
                aid = a["id"]
                label = a.get("label", aid)
                exp_at = a.get("expires_at")
                last_ka = a.get("last_keepalive") or 0

                needs_run = (
                    force
                    or not last_ka
                    or ((now - last_ka) > 6 * 3600 and
                        (not exp_at or exp_at - now < 36 * 3600 or
                         a.get("ok") is not True))
                )
                if not needs_run:
                    skipped.append({"id": aid, "label": label, "reason": "会话充足且近期已保活"})
                    continue

                log.info("【自动保活】正在为账号 %s (%s) 执行静默续期与 VM 唤醒...", label, aid)
                res = await asyncio.to_thread(_probe_account_sync, aid, False)
                results.append(res)
                log.info("【自动保活】账号 %s 执行结果: ok=%s expires_at=%s", label, res.get("ok"), res.get("expires_at"))
                await asyncio.sleep(0.5)

            summary = {
                "checked_at": now,
                "refreshed_count": len(results),
                "refreshed": results,
                "skipped_count": len(skipped),
                "skipped": skipped,
            }
            KEEPALIVE_STATE["last_result"] = summary
            KEEPALIVE_STATE["next_run"] = now + 900
            return summary
        finally:
            KEEPALIVE_STATE["running"] = False


def _warmup_browser_sync():
    # Only start Chrome. A throwaway page would hold the account until navigation completes.
    engine.start()


async def _keepalive_loop():
    """后台常驻守护任务：每 15 分钟轮询一次账号健康状态并保持 VM 热备，同时静默同步仓库更新。"""
    log.info("【自动保活守护进程】已启动，检测周期: 15 分钟")
    await asyncio.sleep(1)
    try:
        await asyncio.to_thread(_check_update_sync, True)
    except Exception:
        pass
    try:
        await asyncio.to_thread(_warmup_browser_sync)
    except Exception as e:  # noqa: BLE001
        log.warning("【浏览器预热】异常: %s", e)
    while True:
        try:
            await asyncio.to_thread(_check_update_sync, True)
        except Exception:
            pass
        try:
            await run_keepalive_all(force=False)
        except Exception as e:  # noqa: BLE001
            log.error("【自动保活守护进程】轮询异常: %s", e)
        await asyncio.sleep(900)


@app.post("/admin/accounts/keepalive")
async def trigger_keepalive_all(force: bool = True, _=Depends(auth)):
    """管理员手动触发一次全账号保活续期。"""
    if KEEPALIVE_STATE["running"]:
        return {"status": "busy", "message": "保活任务正在执行中，请稍候"}
    return await run_keepalive_all(force=force)


@app.post("/admin/accounts/{aid}/keepalive")
async def trigger_keepalive_single(aid: str, _=Depends(auth)):
    """手动针对单个账号执行保活续期。"""
    return await asyncio.to_thread(_probe_account_sync, aid, False)


@app.get("/admin/keepalive/status")
def get_keepalive_status(_=Depends(auth)):
    """获取保活守护协程状态。"""
    return KEEPALIVE_STATE


# ------------------------- 仓库实时更新检测、通知与一键在线升级 -------------------------
REPO_SLUG = os.environ.get("MUSE2API_REPOSITORY", "czg86389-hub/muse2api")
if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", REPO_SLUG):
    raise ValueError("Invalid MUSE2API_REPOSITORY")
REPO_REF = os.environ.get("MUSE2API_REPO_REF", "main")
REPO_URL = f"https://github.com/{REPO_SLUG}"
MANAGED_DEPLOYMENT = os.environ.get("MUSE2API_MANAGED_DEPLOYMENT", "0") == "1"
TRACKED_REPO_PATHS = [
    "app.py", "engine.py", "store.py", "cdp.py", "config.py", "proxy.py",
    "generation_timing.py", "thumbnails.py", "GENERATION_QUEUE.md", "VERSION_REPORTING.md",
    "admin.html", "README.md", "version.json", "requirements.txt",
    "Dockerfile", "docker-compose.yml", ".env.example", ".gitignore",
    "LICENSE", "extension", "deploy", "tools",
]
_UPDATE_CACHE: dict[str, Any] = {"ts": 0.0, "data": None}


def _read_env_key(key: str) -> str:
    val = os.environ.get(key, "").strip()
    if val:
        return val
    path = os.path.join(CFG.base_dir, ".env")
    try:
        with open(path, encoding="utf-8") as f:
            for ln in f.read().splitlines():
                s = ln.strip()
                if s.startswith(key + "="):
                    return s.split("=", 1)[1].strip()
    except OSError:
        pass
    return ""


def _read_local_version() -> dict:
    p = os.path.join(BASE_DIR, "version.json")
    try:
        with open(p, encoding="utf-8") as f:
            obj = json.load(f)
            if isinstance(obj, dict):
                return obj
    except Exception:
        pass
    return {"version": "1.5.0", "highlights": []}


def _installed_sha_file() -> str:
    return os.path.join(CFG.data_dir, ".installed_sha")


def _git(args: list[str], timeout: int = 30):
    import subprocess
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    return subprocess.run(
        ["git", "-c", f"safe.directory={BASE_DIR}", *args],
        cwd=BASE_DIR,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )


def _ensure_git_repo(token: str = ""):
    """确保 BASE_DIR 已初始化为绑定 czg86389-hub/muse2api 的 Git 仓库。"""
    git_dir = os.path.join(BASE_DIR, ".git")
    remote_url = f"https://x-access-token:{token}@github.com/{REPO_SLUG}.git" if token else f"{REPO_URL}.git"
    if not os.path.isdir(git_dir):
        _git(["init", "-b", "main"])
        _git(["remote", "add", "origin", remote_url])
    else:
        _git(["remote", "set-url", "origin", remote_url])
    _git(["config", "user.name", "czg86389-hub"])
    _git(["config", "user.email", "czg86389-hub@users.noreply.github.com"])


def _check_update_sync(force: bool = False, _auto_upgrade: bool = False) -> dict:
    """A check is read-only. Report installed files and remote state separately."""
    now = time.time()
    if not force and _UPDATE_CACHE["data"] and now - _UPDATE_CACHE["ts"] < 90:
        return _UPDATE_CACHE["data"]
    import requests
    from urllib.parse import quote
    local = _read_local_version()
    local_version = str(local.get("version") or "unknown")
    local_sha = os.environ.get("MUSE2API_BUILD_SHA", "").strip()
    has_git = os.path.exists(os.path.join(BASE_DIR, ".git"))
    if not local_sha and has_git:
        result = _git(["rev-parse", "HEAD"])
        if result.returncode == 0:
            local_sha = result.stdout.strip()
    if not local_sha and os.path.isfile(_installed_sha_file()):
        with open(_installed_sha_file()) as f:
            local_sha = f.read().strip()
    local_sha = local_sha[:7]
    local_dirty = False
    if has_git:
        changed = _git(["status", "--porcelain", "--", *TRACKED_REPO_PATHS])
        local_dirty = changed.returncode == 0 and bool(changed.stdout.strip())
    remote_version, remote_sha, remote_commit, remote_msg, remote_time = "", "", "", "", ""
    commits, highlights, highlights_en, errors = [], [], [], []
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "muse2api-updater"}
    token = _read_env_key("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        response = requests.get(
            f"https://api.github.com/repos/{REPO_SLUG}/commits",
            params={"sha": REPO_REF, "per_page": 5}, headers=headers, timeout=6)
        response.raise_for_status()
        raw_commits = response.json()
        remote_commit = raw_commits[0]["sha"] if raw_commits else ""
        for commit in raw_commits:
            info = commit.get("commit") or {}
            commits.append({"sha": commit["sha"][:7], "message": info.get("message", "").split("\n")[0],
                            "date": (info.get("committer") or {}).get("date", ""),
                            "url": commit.get("html_url") or REPO_URL})
        if commits:
            remote_sha, remote_msg, remote_time = (commits[0][k] for k in ("sha", "message", "date"))
    except Exception:
        errors.append("远端提交读取失败")
    # Pin release notes and version to the same commit as the reported remote SHA.
    try:
        response = requests.get(
            f"https://raw.githubusercontent.com/{REPO_SLUG}/{quote(remote_commit or REPO_REF, safe='')}/version.json",
            timeout=6)
        response.raise_for_status()
        remote = response.json()
        remote_version = str(remote.get("version") or "")
        highlights = list(remote.get("highlights") or [])
        highlights_en = list(remote.get("highlights_en") or [])
    except Exception:
        errors.append("远端版本文件读取失败")
    verified = bool(local_sha and remote_sha and remote_version)
    has_update = bool((local_sha and remote_sha and local_sha != remote_sha) or
                      (remote_version and local_version != remote_version))
    data = {"repo_url": REPO_URL, "repo_ref": REPO_REF, "has_git": has_git,
            "local_version": local_version, "local_sha": local_sha,
            "remote_version": remote_version, "remote_sha": remote_sha, "remote_commit": remote_commit,
            "remote_msg": remote_msg, "remote_time": remote_time,
            "has_update": has_update, "up_to_date": (not has_update and not local_dirty) if verified else None,
            "local_dirty": local_dirty,
            "check_error": "; ".join(errors), "managed_deployment": MANAGED_DEPLOYMENT,
            "highlights": highlights, "highlights_en": highlights_en,
            "recent_commits": commits, "checked_at": int(now)}
    _UPDATE_CACHE.update(ts=now, data=data)
    return data


def _upgrade_from_github_sync() -> dict:
    """Explicit upgrades pin one verified remote commit and preserve deployment data."""
    if MANAGED_DEPLOYMENT:
        raise HTTPException(409, "此实例通过镜像部署，请从配置的仓库分支构建并更新容器")
    if GEN_LOCK.locked() or any(t.get("status") in ("queued", "processing") for t in store.tasks.values()):
        raise HTTPException(409, "仍有任务排队或运行，请等待任务完成后更新")
    import requests
    import tarfile
    target = _check_update_sync(force=True, _auto_upgrade=False).get("remote_commit", "")
    if not re.fullmatch(r"[0-9a-f]{40}", target):
        raise HTTPException(502, "无法确认远端目标提交，未执行更新")
    upgraded_via = ""
    try:
        _ensure_git_repo(_read_env_key("GITHUB_TOKEN"))
        for command in (["fetch", "origin", REPO_REF],
                        ["checkout", "-f", target, "--", "."],
                        ["reset", "--mixed", target]):
            result = _git(command, timeout=45)
            result.check_returncode()
        upgraded_via = "git"
    except Exception as exc:
        log.warning("Git 更新未完成，尝试固定提交归档 (%s)", type(exc).__name__)
    if not upgraded_via:
        response = requests.get(f"https://codeload.github.com/{REPO_SLUG}/tar.gz/{target}", timeout=60)
        if response.status_code != 200:
            raise HTTPException(502, f"下载更新包失败 (HTTP {response.status_code})")
        with tarfile.open(fileobj=io.BytesIO(response.content), mode="r:gz") as archive:
            for member in archive.getmembers():
                parts = member.name.split("/", 1)
                if len(parts) < 2 or not parts[1]:
                    continue
                rel = parts[1].replace("\\", "/")
                if rel.startswith("/") or ".." in rel.split("/") or rel == ".env" or rel.startswith("data/") or rel.startswith(".git/"):
                    continue
                path = os.path.join(BASE_DIR, rel)
                if member.isdir():
                    os.makedirs(path, exist_ok=True)
                elif member.isfile():
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                    with archive.extractfile(member) as source, open(path, "wb") as out:
                        out.write(source.read())
        upgraded_via = "tarball"
    # Record what was installed, never a newer remote HEAD observed after the download.
    with open(_installed_sha_file(), "w") as f:
        f.write(target)
    _UPDATE_CACHE["ts"] = 0.0
    status = _check_update_sync(force=True, _auto_upgrade=False)
    status["local_sha"] = target[:7]
    status["has_update"] = bool(status.get("remote_sha") and status["remote_sha"] != target[:7])
    status["up_to_date"] = not status["has_update"] if status.get("remote_sha") else None
    return {"ok": True, "via": upgraded_via, "installed_sha": target,
            "message": f"已安装版本 {_read_local_version().get('version')} ({target[:7]})", "status": status}


@app.get("/admin/update/check")
@app.get("/admin/repo/status")
async def admin_check_update(force: bool = False):
    """供所有已部署节点实时检测 GitHub 官方仓库是否有新版本更新。"""
    return await asyncio.to_thread(_check_update_sync, force)


@app.post("/admin/update/upgrade")
@app.post("/admin/repo/pull")
async def admin_upgrade_now(payload: dict = Body(default={}), _=Depends(auth)):
    """一键从 GitHub 官方仓库拉取最新更新并自动平滑重启服务。"""
    res = await asyncio.to_thread(_upgrade_from_github_sync)
    restart = payload.get("restart", True) if isinstance(payload, dict) else True
    if restart:
        def _delayed_restart():
            time.sleep(0.5)
            try:
                engine.stop()
            except Exception:
                pass
            os._exit(0)
        threading.Thread(target=_delayed_restart, daemon=True).start()
    return res


@app.post("/admin/repo/push")
async def admin_repo_push(payload: dict = Body(default={}), _=Depends(auth)):
    """维护者专用：将当前节点核心代码推送到 GitHub 仓库（自动过滤 .env 与 data 目录）。"""
    msg = (payload.get("message") or "").strip() or f"chore: sync update ({time.strftime('%Y-%m-%d %H:%M:%S')})"
    new_token = (payload.get("github_token") or "").strip()
    if new_token:
        _persist_env("GITHUB_TOKEN", new_token)
        os.environ["GITHUB_TOKEN"] = new_token
    token = new_token or _read_env_key("GITHUB_TOKEN")

    def _do_push():
        _ensure_git_repo(token)
        existing_paths = [p for p in TRACKED_REPO_PATHS if os.path.exists(os.path.join(BASE_DIR, p))]
        _git(["add", "--", *existing_paths])
        st = _git(["status", "--porcelain", "--", *existing_paths])
        committed = False
        if st.stdout.strip():
            c_res = _git(["commit", "-m", msg])
            if c_res.returncode != 0:
                raise HTTPException(500, f"Git commit 失败: {c_res.stderr or c_res.stdout}")
            committed = True
        p_res = _git(["push", "origin", "HEAD:main"], timeout=60)
        if p_res.returncode != 0:
            err = (p_res.stderr or p_res.stdout or "").strip()
            raise HTTPException(500, f"Git push 失败: {err[:300]}")
        _UPDATE_CACHE["ts"] = 0.0
        status = _check_update_sync(force=True)
        return {
            "ok": True,
            "committed": committed,
            "message": "已成功提交并推送到 GitHub 仓库",
            "status": status,
        }

    return await asyncio.to_thread(_do_push)


@app.on_event("startup")
async def _startup():
    for task in list(store.tasks.values()):
        if task.get("kind") in ("image", "video") and task.get("status") in ("queued", "processing"):
            store.update_task(task["id"], status="failed", error="服务重启中断了任务，请先在 Muse 核对是否已生成")
            if _can_retrieve(task):
                retrieve_video(task["id"])
    if not CFG.api_key:
        import secrets
        new_key = "m2a_" + secrets.token_hex(24)
        CFG.api_key = new_key
        _persist_env("MUSE2API_KEY", new_key)
        log.info("🔑 未检测到 MUSE2API_KEY，已自动生成初始密钥: %s", new_key)
    asyncio.create_task(_keepalive_loop())


@app.on_event("shutdown")
def _shutdown():
    engine.stop()
