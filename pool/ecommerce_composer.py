"""带货视频后端工具：逐镜配音合成（edge-tts + Windows SAPI 兜底）与 FFmpeg 合成（拉齐/字幕/转场/BGM）。"""
from __future__ import annotations

import asyncio
import base64
import logging
import os
import re
import shutil
import subprocess
import tempfile
import urllib.request
import uuid
from typing import Any

log = logging.getLogger("muse2api.ecommerce")

VOICE_PRESETS = {
    "xiaoxiao": "zh-CN-XiaoxiaoNeural",
    "xiaoyi": "zh-CN-XiaoyiNeural",
    "yunxi": "zh-CN-YunxiNeural",
    "yunjian": "zh-CN-YunjianNeural",
    "xiaobei": "zh-CN-liaoning-XiaobeiNeural",
}


def get_ffmpeg_exe() -> str:
    try:
        import imageio_ffmpeg  # type: ignore
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and os.path.exists(exe):
            return exe
    except Exception:
        pass
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    raise RuntimeError("未找到可用的 FFmpeg 可执行文件，请安装 imageio-ffmpeg 或配置系统 ffmpeg")


def probe_duration(file_path: str) -> float:
    """用 ffmpeg -i 解析媒体真实时长（秒）。"""
    ffmpeg = get_ffmpeg_exe()
    proc = subprocess.run(
        [ffmpeg, "-hide_banner", "-i", file_path],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="ignore",
        timeout=20,
    )
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", proc.stderr or "")
    if not m:
        return 0.0
    h, mn, sec = int(m.group(1)), int(m.group(2)), float(m.group(3))
    return round(h * 3600 + mn * 60 + sec, 3)


def _resolve_voice(voice: str | None) -> str:
    v = (voice or "xiaoxiao").strip()
    if v in VOICE_PRESETS:
        return VOICE_PRESETS[v]
    if v.startswith("zh-") or v.startswith("en-"):
        return v
    return VOICE_PRESETS["xiaoxiao"]


async def synthesize_tts(text: str, voice: str | None, media_dir: str, rate: str = "+0%") -> dict[str, Any]:
    """合成单镜口播音频并量出真实时长。"""
    clean_text = re.sub(r"\s+", " ", (text or "").strip())
    if not clean_text:
        raise ValueError("口播文案不能为空")
    os.makedirs(media_dir, exist_ok=True)
    voice_name = _resolve_voice(voice)
    out_name = f"tts_{uuid.uuid4().hex}.mp3"
    out_path = os.path.join(media_dir, out_name)

    used_edge = False
    try:
        import edge_tts  # type: ignore
        communicate = edge_tts.Communicate(clean_text, voice=voice_name, rate=rate or "+0%")
        await communicate.save(out_path)
        if os.path.exists(out_path) and os.path.getsize(out_path) > 200:
            used_edge = True
    except Exception as exc:
        log.warning("edge-tts 合成失败，尝试 Windows 本地语音兜底: %s", exc)

    if not used_edge:
        wav_path = out_path.replace(".mp3", ".wav")
        safe_txt = clean_text.replace("'", "''")
        ps_cmd = (
            "Add-Type -AssemblyName System.Speech; "
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
            f"$s.SetOutputToWaveFile('{wav_path}'); "
            f"$s.Speak('{safe_txt}'); "
            "$s.Dispose();"
        )
        res = await asyncio.to_thread(
            subprocess.run,
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            timeout=45,
        )
        if res.returncode != 0 or not os.path.exists(wav_path) or os.path.getsize(wav_path) < 200:
            raise RuntimeError(f"配音合成失败（edge-tts 与本地语音均不可用）：{res.stderr[:200]}")
        ffmpeg = get_ffmpeg_exe()
        await asyncio.to_thread(
            subprocess.run,
            [ffmpeg, "-y", "-i", wav_path, "-codec:a", "libmp3lame", "-qscale:a", "4", out_path],
            capture_output=True,
            timeout=30,
        )
        try:
            os.remove(wav_path)
        except OSError:
            pass

    dur = await asyncio.to_thread(probe_duration, out_path)
    if dur <= 0:
        dur = max(1.0, round(len(clean_text) / 4.2, 2))
    return {
        "filename": out_name,
        "path": out_path,
        "duration_sec": dur,
        "voice": voice_name,
    }


def _materialize_media(url_or_data: str, media_dir: str, tmp_dir: str, prefix: str, default_ext: str) -> str:
    """把 /v1/media/xxx、http(s)://... 或 data:... 转成本地临时文件路径。"""
    src = (url_or_data or "").strip()
    if not src:
        raise ValueError(f"缺少 {prefix} 素材地址")
    # 直接命中本地 media_dir
    m_local = re.search(r"/v1/media/([A-Za-z0-9._-]+)(?:\?.*)?$", src)
    if m_local:
        local_candidate = os.path.join(media_dir, m_local.group(1))
        if os.path.isfile(local_candidate):
            return local_candidate
    if src.startswith("data:"):
        header, _, b64 = src.partition(",")
        ext = default_ext
        if "mp3" in header or "mpeg" in header:
            ext = ".mp3"
        elif "wav" in header:
            ext = ".wav"
        elif "mp4" in header:
            ext = ".mp4"
        elif "webm" in header:
            ext = ".webm"
        dst = os.path.join(tmp_dir, f"{prefix}_{uuid.uuid4().hex[:8]}{ext}")
        with open(dst, "wb") as f:
            f.write(base64.b64decode(b64))
        return dst
    if src.startswith("http://") or src.startswith("https://"):
        dst = os.path.join(tmp_dir, f"{prefix}_{uuid.uuid4().hex[:8]}{default_ext}")
        req = urllib.request.Request(src, headers={"User-Agent": "MuseStudio/1.0"})
        with urllib.request.urlopen(req, timeout=60) as resp, open(dst, "wb") as out:
            shutil.copyfileobj(resp, out)
        return dst
    if os.path.isfile(src):
        return src
    raise ValueError(f"无法读取 {prefix} 素材：{src[:80]}")


def _fmt_ass_time(sec: float) -> str:
    s = max(0.0, sec)
    h = int(s // 3600)
    m = int((s % 3600) // 60)
    rem = s % 60
    return f"{h}:{m:02d}:{rem:05.2f}"


def _wrap_subtitle(text: str, max_chars: int = 16) -> str:
    clean = re.sub(r"\s+", " ", (text or "").strip())
    if not clean:
        return ""
    if len(clean) <= max_chars:
        return clean

    # 优先按标点断行，且严格控制在最多 2 行、两边尽量均衡（杜绝末 1~2 字孤悬第三行）
    puncts = set("，。！？、；：,.!?; ")
    mid = len(clean) / 2.0
    best_idx = -1
    best_score = 1e9
    for idx, ch in enumerate(clean[:-1]):
        if ch not in puncts:
            continue
        left_len = idx + 1
        right_len = len(clean) - left_len
        if left_len < 3 or right_len < 3:
            continue
        # 只有两行都不超出单行容量时，才采用该标点断行，避免渲染器二次折出第 3 行
        if left_len <= max_chars + 1 and right_len <= max_chars + 1:
            score = abs(left_len - mid)
            if score < best_score:
                best_score = score
                best_idx = left_len

    if best_idx > 0:
        left = clean[:best_idx].strip()
        right = clean[best_idx:].strip()
        if left and right:
            return f"{left}\\N{right}"

    # 若单句较长且无合适的标点居中点，直接按中点均衡拆成 2 行（保证最多 2 行）
    split_at = (len(clean) + 1) // 2
    # 如果中点附近 ±2 字内有标点，优先贴靠标点
    for offset in (0, -1, 1, -2, 2):
        cand = split_at + offset
        if 3 <= cand <= len(clean) - 3 and clean[cand - 1] in puncts:
            split_at = cand
            break
    left = clean[:split_at].strip()
    right = clean[split_at:].strip()
    return f"{left}\\N{right}" if (left and right) else clean


def _write_ass_file(path: str, entries: list[tuple[float, float, str]], width: int, height: int) -> None:
    font_size = 38 if width <= 720 else 46
    margin_v = 130 if height > width else 64
    max_chars = 16 if height > width else 24
    header = (
        "[Script Info]\n"
        "ScriptType: v4.00+\n"
        f"PlayResX: {width}\n"
        f"PlayResY: {height}\n"
        "WrapStyle: 2\n"
        "ScaledBorderAndShadow: yes\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Default,Microsoft YaHei,{font_size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,"
        f"-1,0,0,0,100,100,1,0,1,3.5,1,2,36,36,{margin_v},1\n\n"
        "[Events]\n"
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    lines = [header]
    for start, end, text in entries:
        wrapped = _wrap_subtitle(text, max_chars=max_chars)
        if not wrapped:
            continue
        safe = wrapped.replace("{", "(").replace("}", ")")
        lines.append(f"Dialogue: 0,{_fmt_ass_time(start)},{_fmt_ass_time(end)},Default,,0,0,0,,{safe}\n")
    with open(path, "w", encoding="utf-8-sig") as f:
        f.writelines(lines)


def compose_ecommerce_video(
    shots: list[dict[str, Any]],
    media_dir: str,
    aspect_ratio: str = "9:16",
    transition: str = "cut",
    bgm_url: str | None = None,
    bgm_volume: float = 0.12,
) -> dict[str, Any]:
    """把多镜视频 + 逐镜口播配音拉齐、拼接、烧录整句加粗字幕并混入 BGM。"""
    if not shots:
        raise ValueError("至少需要 1 个分镜才能合成成片")
    ffmpeg = get_ffmpeg_exe()
    os.makedirs(media_dir, exist_ok=True)
    ar = (aspect_ratio or "9:16").strip()
    if ar == "16:9":
        w, h = 1280, 720
    elif ar == "1:1":
        w, h = 720, 720
    else:
        w, h = 720, 1280

    tmp_dir = tempfile.mkdtemp(prefix="ecom_compose_")
    try:
        prepared: list[dict[str, Any]] = []
        for idx, shot in enumerate(shots):
            v_path = _materialize_media(shot.get("video_url") or "", media_dir, tmp_dir, f"vid_{idx}", ".mp4")
            a_url = (shot.get("audio_url") or "").strip()
            a_path = _materialize_media(a_url, media_dir, tmp_dir, f"aud_{idx}", ".mp3") if a_url else None
            v_dur = probe_duration(v_path) or float(shot.get("duration") or 5.0)
            a_dur = (probe_duration(a_path) if a_path else 0.0) or float(shot.get("audio_duration") or 0.0)
            if a_dur > 0:
                target_dur = a_dur + 0.3
            else:
                target_dur = min(max(v_dur, 1.0), float(shot.get("duration") or v_dur))

            if v_dur < target_dur:
                slow = min(2.0, target_dur / max(v_dur, 0.2))
                slowed_dur = v_dur * slow
                freeze_pad = min(1.0, max(0.0, target_dur - slowed_dur))
                actual_dur = round(slowed_dur + freeze_pad, 3)
            else:
                slow = 1.0
                freeze_pad = 0.0
                actual_dur = round(target_dur, 3)

            # 逐镜预处理成统一规格（帧率/尺寸/慢放拉齐/末帧定格/音频对齐），避免复杂单图滤镜内存溢出
            norm_v = os.path.join(tmp_dir, f"shot_{idx}.mp4")
            vf_parts = [
                f"scale={w}:{h}:force_original_aspect_ratio=increase",
                f"crop={w}:{h}",
                "setsar=1",
                "fps=30",
            ]
            if slow > 1.005:
                vf_parts.append(f"setpts={slow:.4f}*PTS")
            if freeze_pad > 0.02:
                vf_parts.append(f"tpad=stop_mode=clone:stop_duration={freeze_pad:.3f}")
            vf_parts.append(f"trim=duration={actual_dur:.3f}")
            vf_parts.append("setpts=PTS-STARTPTS")
            vf_str = ",".join(vf_parts)

            if a_path:
                cmd = [
                    ffmpeg, "-y", "-i", v_path, "-i", a_path,
                    "-filter_complex",
                    f"[0:v]{vf_str}[v];[1:a]aresample=44100,aformat=channel_layouts=stereo,apad,atrim=0:{actual_dur:.3f},asetpts=PTS-STARTPTS[a]",
                    "-map", "[v]", "-map", "[a]",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "128k",
                    norm_v,
                ]
            else:
                cmd = [
                    ffmpeg, "-y", "-i", v_path,
                    "-f", "lavfi", "-i", f"anullsrc=channel_layout=stereo:sample_rate=44100",
                    "-filter_complex",
                    f"[0:v]{vf_str}[v];[1:a]atrim=0:{actual_dur:.3f},asetpts=PTS-STARTPTS[a]",
                    "-map", "[v]", "-map", "[a]",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "128k",
                    norm_v,
                ]
            res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="ignore", timeout=120)
            if res.returncode != 0:
                raise RuntimeError(f"第 {idx + 1} 镜预处理失败：{res.stderr[-300:]}")
            prepared.append({
                "path": norm_v,
                "dur": actual_dur,
                "subtitle": (shot.get("subtitle") or "").strip(),
            })

        # 计算字幕时间轴与转场
        use_xfade = transition == "xfade" and len(prepared) >= 2
        fade_d = 0.35 if use_xfade else 0.0
        if use_xfade:
            min_d = min(p["dur"] for p in prepared)
            fade_d = min(0.35, max(0.15, min_d / 3.0))

        sub_entries: list[tuple[float, float, str]] = []
        cursor = 0.0
        for idx, p in enumerate(prepared):
            start_t = cursor
            end_t = cursor + p["dur"] - (fade_d if (use_xfade and idx < len(prepared) - 1) else 0.0)
            if p["subtitle"]:
                sub_entries.append((start_t, max(start_t + 0.3, end_t - 0.1), p["subtitle"]))
            cursor = end_t
        total_dur = max(0.5, cursor)

        ass_name = "subtitles.ass"
        _write_ass_file(os.path.join(tmp_dir, ass_name), sub_entries, w, h)

        # 拼接视频 + 音频
        merged_mp4 = os.path.join(tmp_dir, "merged.mp4")
        if len(prepared) == 1:
            shutil.copyfile(prepared[0]["path"], merged_mp4)
        elif not use_xfade:
            concat_txt = os.path.join(tmp_dir, "concat.txt")
            with open(concat_txt, "w", encoding="utf-8") as f:
                for p in prepared:
                    safe_p = p["path"].replace("\\", "/").replace("'", "'\\''")
                    f.write(f"file '{safe_p}'\n")
            res = subprocess.run(
                [ffmpeg, "-y", "-f", "concat", "-safe", "0", "-i", concat_txt, "-c", "copy", merged_mp4],
                capture_output=True, text=True, encoding="utf-8", errors="ignore", timeout=120,
            )
            if res.returncode != 0:
                raise RuntimeError(f"视频拼接失败：{res.stderr[-300:]}")
        else:
            inputs: list[str] = []
            for p in prepared:
                inputs += ["-i", p["path"]]
            v_chains: list[str] = []
            a_chains: list[str] = []
            cur_v = "[0:v]"
            cur_a = "[0:a]"
            offset = prepared[0]["dur"] - fade_d
            for idx in range(1, len(prepared)):
                next_v = f"[v{idx}]"
                next_a = f"[a{idx}]"
                v_chains.append(f"{cur_v}[{idx}:v]xfade=transition=fade:duration={fade_d:.3f}:offset={max(0.0, offset):.3f}{next_v}")
                a_chains.append(f"{cur_a}[{idx}:a]acrossfade=d={fade_d:.3f}:c1=tri:c2=tri{next_a}")
                cur_v = next_v
                cur_a = next_a
                offset += prepared[idx]["dur"] - fade_d
            fc = ";".join(v_chains + a_chains)
            res = subprocess.run(
                [ffmpeg, "-y", *inputs, "-filter_complex", fc, "-map", cur_v, "-map", cur_a,
                 "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", "-b:a", "128k", merged_mp4],
                capture_output=True, text=True, encoding="utf-8", errors="ignore", timeout=180,
            )
            if res.returncode != 0:
                raise RuntimeError(f"交叉淡化合成失败：{res.stderr[-300:]}")

        # 烧录整句字幕 + 混入低音量 BGM（结尾淡出）
        out_name = f"ecom_{uuid.uuid4().hex}.mp4"
        out_path = os.path.join(media_dir, out_name)
        bgm_path = _materialize_media(bgm_url, media_dir, tmp_dir, "bgm", ".mp3") if (bgm_url or "").strip() else None
        vol = max(0.02, min(0.5, float(bgm_volume or 0.12)))
        fade_out_st = max(0.0, total_dur - 2.0)

        if bgm_path:
            cmd = [
                ffmpeg, "-y",
                "-i", merged_mp4,
                "-stream_loop", "-1", "-i", bgm_path,
                "-filter_complex",
                f"[0:v]ass={ass_name}[v];"
                f"[1:a]aresample=44100,aformat=channel_layouts=stereo,atrim=0:{total_dur:.3f},volume={vol:.2f},afade=t=out:st={fade_out_st:.2f}:d=2.0[bgm];"
                f"[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[a]",
                "-map", "[v]", "-map", "[a]",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
                out_path,
            ]
        else:
            cmd = [
                ffmpeg, "-y",
                "-i", merged_mp4,
                "-vf", f"ass={ass_name}",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                "-c:a", "copy", "-movflags", "+faststart",
                out_path,
            ]
        res = subprocess.run(cmd, cwd=tmp_dir, capture_output=True, text=True, encoding="utf-8", errors="ignore", timeout=180)
        if res.returncode != 0:
            raise RuntimeError(f"字幕烧录/混音失败：{res.stderr[-300:]}")
        return {
            "filename": out_name,
            "path": out_path,
            "duration_sec": round(probe_duration(out_path) or total_dur, 2),
            "size": os.path.getsize(out_path),
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def extract_video_frames(video_path: str, media_dir: str, prefix: str = "frame") -> list[dict[str, Any]]:
    """用 FFmpeg 抽取视频首/中/尾 3 帧落盘到 media_dir，用于质检与成片验收。"""
    ffmpeg = get_ffmpeg_exe()
    os.makedirs(media_dir, exist_ok=True)
    dur = probe_duration(video_path) or 3.0
    stamps = [
        round(min(0.4, dur * 0.1), 2),
        round(dur * 0.5, 2),
        round(max(0.1, dur - 0.35), 2),
    ]
    out: list[dict[str, Any]] = []
    for idx, ts in enumerate(stamps):
        fname = f"{prefix}_{uuid.uuid4().hex[:10]}_{idx + 1}.png"
        fpath = os.path.join(media_dir, fname)
        subprocess.run(
            [ffmpeg, "-y", "-ss", f"{ts:.2f}", "-i", video_path, "-frames:v", "1", "-q:v", "2", fpath],
            capture_output=True,
            timeout=30,
        )
        if os.path.isfile(fpath) and os.path.getsize(fpath) > 200:
            out.append({"filename": fname, "path": fpath, "timestamp": ts})
    return out


def extract_last_frame(video_path: str, tmp_dir: str) -> str:
    """抽取视频最后一帧 PNG 供下一镜尾帧衔接。"""
    ffmpeg = get_ffmpeg_exe()
    dur = probe_duration(video_path) or 3.0
    ts = max(0.05, dur - 0.15)
    dst = os.path.join(tmp_dir, f"tail_{uuid.uuid4().hex[:8]}.png")
    res = subprocess.run(
        [ffmpeg, "-y", "-ss", f"{ts:.2f}", "-i", video_path, "-frames:v", "1", "-q:v", "2", dst],
        capture_output=True,
        timeout=30,
    )
    if res.returncode != 0 or not os.path.isfile(dst):
        raise RuntimeError("抽取上一镜尾帧失败")
    return dst


def render_kenburns_clip(image_url_or_data: str, duration: float, media_dir: str, aspect_ratio: str = "9:16") -> dict[str, Any]:
    """人工选择「用原图慢推降级」时，把商品图/定妆图生成平滑慢推镜头 MP4。"""
    ffmpeg = get_ffmpeg_exe()
    os.makedirs(media_dir, exist_ok=True)
    ar = (aspect_ratio or "9:16").strip()
    w, h = (1280, 720) if ar == "16:9" else (720, 720) if ar == "1:1" else (720, 1280)
    dur = max(2.0, min(10.0, float(duration or 5.0)))
    frames = max(30, int(dur * 30))
    tmp_dir = tempfile.mkdtemp(prefix="ecom_kb_")
    try:
        img_path = _materialize_media(image_url_or_data, media_dir, tmp_dir, "kb_img", ".png")
        out_name = f"kb_{uuid.uuid4().hex}.mp4"
        out_path = os.path.join(media_dir, out_name)
        vf = (
            f"scale={w * 2}:{h * 2}:force_original_aspect_ratio=increase,"
            f"crop={w * 2}:{h * 2},"
            f"zoompan=z='min(zoom+0.0012,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={frames}:s={w}x{h}:fps=30,"
            "format=yuv420p"
        )
        res = subprocess.run(
            [ffmpeg, "-y", "-loop", "1", "-i", img_path, "-t", f"{dur:.2f}", "-vf", vf,
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", out_path],
            capture_output=True, text=True, encoding="utf-8", errors="ignore", timeout=60,
        )
        if res.returncode != 0 or not os.path.isfile(out_path):
            raise RuntimeError(f"原图慢推降级渲染失败：{res.stderr[-250:]}")
        return {"filename": out_name, "path": out_path, "duration_sec": dur, "size": os.path.getsize(out_path)}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
