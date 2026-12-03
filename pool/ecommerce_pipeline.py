"""带货视频后端队列状态机：
- 队列语义：一个任务对应一个商品；任务内分镜严格串行、复用同一浏览器页面与同一 Muse 线程；
  多个商品任务按号池账号并发排队、产品间并行。
- 崩溃续跑：每镜产物、耗时、线程信息实时落盘到 ecommerce_jobs.json，中断后可从最后一镜已完成处恢复。
- 出片质检门：每镜生成后抽首/中/尾 3 帧做色温漂移 + Muse 自检偏差判定；不通过则在同页同线程自动重做 1 次；
  仍不通过则停在该镜交人工三选一（再重生 / 用原图慢推降级 / 弃镜），降级绝不自动发生。
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from typing import Any, Callable

from ecommerce_composer import (
    compose_ecommerce_video,
    extract_last_frame,
    extract_video_frames,
    render_kenburns_clip,
    synthesize_tts,
)

log = logging.getLogger("muse2api.ecommerce_pipeline")


def _rgb_stats(image_path: str) -> tuple[float, float, float] | None:
    """读取图片平均 R/G/B 用于检测跨镜色温大幅漂移（例如暖灰石台漂成冷蓝）。"""
    try:
        from PIL import Image  # type: ignore
        with Image.open(image_path) as im:
            small = im.convert("RGB").resize((64, 64))
            pixels = list(small.getdata())
            n = len(pixels) or 1
            r = sum(p[0] for p in pixels) / n
            g = sum(p[1] for p in pixels) / n
            b = sum(p[2] for p in pixels) / n
            return (r, g, b)
    except Exception:
        return None


def _file_to_data_url(path: str, mime: str = "image/png") -> str:
    with open(path, "rb") as f:
        return f"data:{mime};base64,{base64.b64encode(f.read()).decode('ascii')}"


class EcommerceJobStore:
    def __init__(self, jobs_file: str):
        self.jobs_file = jobs_file
        self._lock = threading.RLock()
        self.jobs: dict[str, dict[str, Any]] = {}
        self._load()

    def _load(self):
        if os.path.isfile(self.jobs_file):
            try:
                with open(self.jobs_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict):
                    self.jobs = data
            except Exception as exc:
                log.warning("加载 ecommerce_jobs.json 失败: %s", exc)

    def _save(self):
        os.makedirs(os.path.dirname(self.jobs_file), exist_ok=True)
        tmp = self.jobs_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.jobs, f, ensure_ascii=False, indent=2)
        os.replace(tmp, self.jobs_file)

    def create(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            jid = f"ecom_{uuid.uuid4().hex[:12]}"
            now = int(time.time())
            job = {
                "id": jid,
                "status": "queued",
                "product_name": payload.get("product_name") or "未命名商品",
                "aspect_ratio": payload.get("aspect_ratio") or "9:16",
                "voice": payload.get("voice") or "xiaoxiao",
                "visual_bible": payload.get("visual_bible") or "",
                "transition": payload.get("transition") or "cut",
                "bgm_url": payload.get("bgm_url") or "",
                "bgm_volume": float(payload.get("bgm_volume") or 0.12),
                "account_id": payload.get("account_id") or "",
                "thread_url": payload.get("thread_url") or "",
                "shots": payload.get("shots") or [],
                "current_shot_index": 0,
                "final_video_filename": "",
                "final_video_url": "",
                "final_duration_sec": 0.0,
                "final_frames": [],
                "error": "",
                "created_at": now,
                "updated_at": now,
                "started_at": 0.0,
                "finished_at": 0.0,
                "total_elapsed_sec": 0.0,
            }
            self.jobs[jid] = job
            self._save()
            return json.loads(json.dumps(job))

    def get(self, jid: str) -> dict[str, Any] | None:
        with self._lock:
            j = self.jobs.get(jid)
            return json.loads(json.dumps(j)) if j else None

    def list_jobs(self, limit: int = 30) -> list[dict[str, Any]]:
        with self._lock:
            items = sorted(self.jobs.values(), key=lambda x: x.get("created_at") or 0, reverse=True)
            return [json.loads(json.dumps(x)) for x in items[:limit]]

    def mutate(self, jid: str, fn: Callable[[dict[str, Any]], None]) -> dict[str, Any] | None:
        with self._lock:
            j = self.jobs.get(jid)
            if not j:
                return None
            fn(j)
            j["updated_at"] = int(time.time())
            self._save()
            return json.loads(json.dumps(j))


class EcommercePipelineRunner:
    """队列式带货视频状态机执行器。"""

    def __init__(
        self,
        job_store: EcommerceJobStore,
        *,
        cfg,
        account_pool,
        engine,
        account_store,
        media_url_fn: Callable[[str], str],
        build_prompt_fn: Callable,
        prepare_refs_fn: Callable,
        reference_kinds_fn: Callable,
        bind_proxy_fn: Callable,
        clear_proxy_fn: Callable,
        renew_persist_fn: Callable,
        sync_cookies_fn: Callable,
    ):
        self.job_store = job_store
        self.cfg = cfg
        self.account_pool = account_pool
        self.engine = engine
        self.account_store = account_store
        self.media_url_fn = media_url_fn
        self.build_prompt_fn = build_prompt_fn
        self.prepare_refs_fn = prepare_refs_fn
        self.reference_kinds_fn = reference_kinds_fn
        self.bind_proxy_fn = bind_proxy_fn
        self.clear_proxy_fn = clear_proxy_fn
        self.renew_persist_fn = renew_persist_fn
        self.sync_cookies_fn = sync_cookies_fn
        self._active_jobs: set[str] = set()
        self._active_lock = threading.Lock()

    def start_job(self, jid: str) -> bool:
        with self._active_lock:
            if jid in self._active_jobs:
                return False
            self._active_jobs.add(jid)
        t = threading.Thread(target=self._run_wrapper, args=(jid,), daemon=True)
        t.start()
        return True

    def _run_wrapper(self, jid: str):
        try:
            self._run_job(jid)
        finally:
            with self._active_lock:
                self._active_jobs.discard(jid)

    def _qc_shot(
        self,
        video_path: str,
        reply_text: str,
        baseline_rgb: tuple[float, float, float] | None,
        shot_idx: int,
    ) -> dict[str, Any]:
        """出片质检门：抽首/中/尾 3 帧，核对色温漂移 + Muse 自检报告中的严重产品变形。"""
        frames = extract_video_frames(video_path, self.cfg.media_dir, prefix=f"qc_s{shot_idx + 1}")
        frame_urls = [
            {"filename": fr["filename"], "url": self.media_url_fn(fr["filename"]), "timestamp": fr["timestamp"]}
            for fr in frames
        ]
        issues: list[str] = []

        # 1. 色温/色调漂移检测（对比第1镜基线或参考图，重点防暖灰漂冷蓝）
        avg_rgb = None
        if frames:
            stats = [_rgb_stats(fr["path"]) for fr in frames]
            valid = [s for s in stats if s]
            if valid:
                avg_rgb = (
                    sum(s[0] for s in valid) / len(valid),
                    sum(s[1] for s in valid) / len(valid),
                    sum(s[2] for s in valid) / len(valid),
                )
        color_shift = 0.0
        if avg_rgb and baseline_rgb:
            # 专门检测“偏冷蓝”色温漂移（B > R 且相对第1镜基线向蓝通道大幅偏移）；
            # 跨镜切入人手/肤色特写时 R 通道自然升高（暖色增加），不应误判为冷蓝偏色。
            base_br = baseline_rgb[2] - baseline_rgb[0]
            cur_br = avg_rgb[2] - avg_rgb[0]
            cold_delta = round(cur_br - base_br, 1)
            color_shift = cold_delta
            if cur_br > 12.0 and cold_delta > 24.0:
                issues.append(f"色温明显偏冷蓝（B-R={cur_br:.1f}，较首镜冷偏 +{cold_delta}）")

        # 2. Muse 自检文本中的严重产品变形告警
        rt = (reply_text or "").strip()
        if rt and re.search(
            r"产品造型变了|完全变了|变成(?:了)?(?:锤子|斧头|直柄|别的)|严重变形|与参考图(?:明显)?不一致|建议重做",
            rt,
            re.I,
        ):
            issues.append("Muse 自检提示产品造型或结构出现明显偏差")

        passed = len(issues) == 0
        return {
            "passed": passed,
            "reason": "；".join(issues) if issues else "通过（结构与色温一致）",
            "color_shift": color_shift,
            "avg_rgb": [round(x, 1) for x in avg_rgb] if avg_rgb else None,
            "muse_reply": rt[:300],
            "frames": frame_urls,
        }

    def _run_job(self, jid: str):
        job = self.job_store.get(jid)
        if not job:
            return
        t_job_start = time.monotonic()
        self.job_store.mutate(jid, lambda j: (
            j.__setitem__("status", "running"),
            j.__setitem__("error", ""),
            j.__setitem__("started_at", j.get("started_at") or time.time()),
        ))

        # 找到第一个未完成的分镜（支持崩溃续跑：已完成/已降级/已弃镜的全部跳过）
        shots = job.get("shots") or []
        unfinished_indices = [
            i for i, s in enumerate(shots)
            if s.get("status") not in ("done", "degraded", "skipped")
        ]

        # 计算第 1 镜或已有完成镜的色温基线
        baseline_rgb: tuple[float, float, float] | None = None
        for s in shots:
            if s.get("avg_rgb") and len(s["avg_rgb"]) == 3:
                baseline_rgb = tuple(float(x) for x in s["avg_rgb"])  # type: ignore
                break

        cur_acc = None
        tmp_dir = tempfile.mkdtemp(prefix=f"ecom_job_{jid}_")
        try:
            if unfinished_indices:
                preferred_acc = (job.get("account_id") or "").strip() or None
                cur_acc = self.account_pool.acquire(
                    account_id=preferred_acc,
                    rotate=(preferred_acc is None),
                    timeout=self.cfg.video_timeout,
                )
                acc_id = cur_acc["id"]
                self.job_store.mutate(jid, lambda j: j.__setitem__("account_id", acc_id))
                self.bind_proxy_fn(cur_acc)
                refreshed = self.renew_persist_fn(acc_id, wake_vm=True, force=False)
                if refreshed:
                    cur_acc = refreshed
                self.engine.start()

                # 任务内分镜严格串行，复用同一页面与同一 Muse 线程！
                for idx in unfinished_indices:
                    job = self.job_store.get(jid)
                    if not job:
                        return
                    shot = job["shots"][idx]
                    self.job_store.mutate(jid, lambda j, i=idx: (
                        j.__setitem__("current_shot_index", i),
                        j["shots"][i].__setitem__("status", "generating"),
                        j["shots"][i].__setitem__("error", ""),
                    ))

                    def _resolve_local_ref(url_or_data: str) -> str:
                        s = (url_or_data or "").strip()
                        if not s or s.startswith("data:"):
                            return s
                        m_local = re.search(r"/v1/media/([A-Za-z0-9._-]+)(?:\?.*)?$", s)
                        if m_local:
                            p = os.path.join(self.cfg.media_dir, m_local.group(1))
                            if os.path.isfile(p):
                                return _file_to_data_url(p)
                        if os.path.isfile(s):
                            return _file_to_data_url(s)
                        return s

                    # 0. 若开启“定妆图先行”且本镜尚无定妆图，则在同页同线程先出首帧定妆图锁图
                    kf_url = (shot.get("keyframe_url") or "").strip()
                    ref_url = (shot.get("ref_image_url") or "").strip()
                    bible = (job.get("visual_bible") or "").strip()
                    bible_prefix = f"【全片统一视觉锚点】{bible}\n" if bible else ""
                    if (shot.get("generate_keyframe") or job.get("generate_keyframe")) and not kf_url and ref_url:
                        cur_thread_kf = (self.job_store.get(jid) or {}).get("thread_url") or None
                        kf_refs = self.prepare_refs_fn([_resolve_local_ref(ref_url)])
                        kf_prompt = (
                            f"{bible_prefix}"
                            f"请先生成本镜的 {job.get('aspect_ratio') or '9:16'} 竖屏首帧定妆图（静态图，不要拼图、不要分屏、不要文字水印）。"
                            f"严格还原参考图中的商品外形、比例、颜色、螺丝与弧形刀刃结构，绝不改变产品造型："
                            f"{shot.get('visual_prompt') or ''}"
                        )
                        try:
                            kf_res = self.engine.generate(
                                cur_acc["cookies"],
                                kf_prompt,
                                expect="image",
                                timeout=self.cfg.image_timeout,
                                expires=cur_acc.get("cookies_exp"),
                                account_id=acc_id,
                                reference_images=kf_refs,
                                thread_url=cur_thread_kf,
                                allow_text_only=False,
                            )
                            self.sync_cookies_fn(acc_id)
                            kf_turl = kf_res.get("thread_url") or cur_thread_kf or ""
                            if kf_turl:
                                self.job_store.mutate(jid, lambda j, u=kf_turl: j.__setitem__("thread_url", u))
                            kf_url = self.media_url_fn(kf_res["filename"])
                            self.job_store.mutate(jid, lambda j, i=idx, u=kf_url, fn=kf_res["filename"]: (
                                j["shots"][i].__setitem__("keyframe_url", u),
                                j["shots"][i].__setitem__("keyframe_filename", fn),
                            ))
                        except Exception as kf_exc:  # noqa: BLE001
                            log.warning("第 %d 镜定妆图生成失败，回退直接用原始母图生视频: %s", idx + 1, kf_exc)

                    # 构造双图参考：优先定妆图/上一镜尾帧作[图1] + 原始商品母图作[图2]
                    raw_refs: list[str] = []
                    if kf_url:
                        raw_refs.append(_resolve_local_ref(kf_url))
                    elif shot.get("same_scene_as_prev") and idx > 0:
                        prev_shot = job["shots"][idx - 1]
                        prev_fname = prev_shot.get("video_filename") or ""
                        prev_path = os.path.join(self.cfg.media_dir, prev_fname) if prev_fname else ""
                        if prev_path and os.path.isfile(prev_path):
                            tail_png = extract_last_frame(prev_path, tmp_dir)
                            raw_refs.append(_file_to_data_url(tail_png))
                    if ref_url:
                        raw_refs.append(_resolve_local_ref(ref_url))

                    prepared_refs = self.prepare_refs_fn(raw_refs)
                    kinds = self.reference_kinds_fn(prepared_refs)

                    frame_hint = (
                        "请严格以[图1]首帧定妆图作为起始画面，产品外观细节严格以[图2]原始商品主图为准："
                        if kf_url and len(prepared_refs) >= 2
                        else "请严格以[图1]上一镜结尾画面作为本镜首帧承接，产品外观细节严格以[图2]原始商品主图为准："
                        if shot.get("same_scene_as_prev") and len(prepared_refs) >= 2
                        else ""
                    )
                    base_prompt = f"{bible_prefix}{frame_hint}{shot.get('visual_prompt') or ''}".strip()

                    from types import SimpleNamespace
                    pseudo_req = SimpleNamespace(
                        prompt=base_prompt,
                        aspect_ratio=job.get("aspect_ratio") or "9:16",
                        size=None,
                        duration=int(shot.get("duration") or 6),
                        resolution="720p",
                        fps=30,
                        mode="frames_strict",
                        extra=None,
                        image=None,
                        images=prepared_refs,
                        videos=None,
                        audios=None,
                        files=None,
                        image_url=None,
                        reference_image=None,
                    )
                    full_prompt = self.build_prompt_fn(pseudo_req, kinds)

                    # 最多 2 次尝试（首生成 + 质检不通过/Muse 主动拦截时同页同线程自动重做 1 次）
                    from engine import MuseNeedInputError
                    qc_passed = False
                    last_res = None
                    last_qc_reason = ""
                    last_need_input_opts: list[str] = []
                    t_shot_start = time.monotonic()
                    for attempt in (1, 2):
                        cur_thread = (self.job_store.get(jid) or {}).get("thread_url") or None
                        if attempt == 1:
                            send_prompt = full_prompt
                        elif last_need_input_opts:
                            chosen_opt = last_need_input_opts[0]
                            send_prompt = (
                                f"选「{chosen_opt}」直接出视频。"
                                f"请保持全片视觉锚点（{bible}）和产品原貌，无需再追问确认，直接生成本镜视频。"
                            )
                        else:
                            send_prompt = (
                                f"上一版这一镜质检未通过：{last_qc_reason}。"
                                f"请保持全片视觉锚点（{bible}）和产品原貌，严格按本镜要求重新生成这一镜：{shot.get('visual_prompt') or ''}"
                            )
                        send_refs = prepared_refs if (attempt == 1 or not last_need_input_opts or not cur_thread) else None
                        if attempt == 2:
                            self.job_store.mutate(jid, lambda j, i=idx: j["shots"][i].__setitem__("status", "qc_retry"))

                        try:
                            res = self.engine.generate(
                                cur_acc["cookies"],
                                send_prompt,
                                expect="video",
                                timeout=self.cfg.video_timeout,
                                expires=cur_acc.get("cookies_exp"),
                                account_id=acc_id,
                                reference_images=send_refs,
                                thread_url=cur_thread,
                                allow_text_only=False,
                            )
                        except MuseNeedInputError as need_exc:
                            self.sync_cookies_fn(acc_id)
                            if need_exc.thread_url:
                                self.job_store.mutate(jid, lambda j, u=need_exc.thread_url: j.__setitem__("thread_url", u))
                            last_need_input_opts = list(need_exc.options or [])
                            qc = {
                                "passed": False,
                                "reason": f"Muse 质检主动拦截：{need_exc.reply_text[:160]}",
                                "color_shift": 0.0,
                                "avg_rgb": None,
                                "muse_reply": need_exc.reply_text[:300],
                                "options": last_need_input_opts,
                                "frames": [],
                                "attempt": attempt,
                            }
                            last_qc_reason = qc["reason"]
                            self.job_store.mutate(jid, lambda j, i=idx, rec=qc: (
                                j["shots"][i].setdefault("qc_records", []).append(rec),
                            ))
                            continue

                        self.sync_cookies_fn(acc_id)
                        new_turl = res.get("thread_url") or cur_thread or ""
                        if new_turl:
                            self.job_store.mutate(jid, lambda j, u=new_turl: j.__setitem__("thread_url", u))

                        last_res = res
                        last_need_input_opts = []
                        self.job_store.mutate(jid, lambda j, i=idx: j["shots"][i].__setitem__("status", "qc_checking"))
                        qc = self._qc_shot(res["path"], res.get("reply_text") or "", baseline_rgb, idx)
                        qc["attempt"] = attempt
                        last_qc_reason = qc["reason"]

                        self.job_store.mutate(jid, lambda j, i=idx, rec=qc: (
                            j["shots"][i].setdefault("qc_records", []).append(rec),
                            j["shots"][i].__setitem__("qc_frames", rec["frames"]),
                            j["shots"][i].__setitem__("avg_rgb", rec.get("avg_rgb")),
                        ))

                        if qc["passed"]:
                            qc_passed = True
                            if baseline_rgb is None and qc.get("avg_rgb"):
                                baseline_rgb = tuple(float(x) for x in qc["avg_rgb"])  # type: ignore
                            break

                    shot_elapsed = round(time.monotonic() - t_shot_start, 1)
                    vurl = self.media_url_fn(last_res["filename"]) if last_res else ""
                    if qc_passed and last_res:
                        self.job_store.mutate(jid, lambda j, i=idx, r=last_res, u=vurl, el=shot_elapsed: (
                            j["shots"][i].__setitem__("status", "done"),
                            j["shots"][i].__setitem__("video_filename", r["filename"]),
                            j["shots"][i].__setitem__("video_url", u),
                            j["shots"][i].__setitem__("elapsed_sec", round((j["shots"][i].get("elapsed_sec") or 0) + el, 1)),
                            j["shots"][i].__setitem__("reply_text", r.get("reply_text") or ""),
                        ))
                    else:
                        # 自动重做 1 次仍不过 → 停在该镜交人工三选一（绝不自动降级）
                        vfname = last_res["filename"] if last_res else ""
                        self.job_store.mutate(jid, lambda j, i=idx, vf=vfname, u=vurl, el=shot_elapsed, reason=last_qc_reason: (
                            j["shots"][i].__setitem__("status", "needs_human"),
                            j["shots"][i].__setitem__("video_filename", vf) if vf else None,
                            j["shots"][i].__setitem__("video_url", u) if u else None,
                            j["shots"][i].__setitem__("elapsed_sec", round((j["shots"][i].get("elapsed_sec") or 0) + el, 1)),
                            j["shots"][i].__setitem__("error", f"自动重做后质检仍未通过：{reason}"),
                            j.__setitem__("status", "needs_human"),
                            j.__setitem__("error", f"第 {i + 1} 镜质检未通过，等待人工处置（再重生 / 原图慢推降级 / 弃镜）"),
                        ))
                        return
        except Exception as exc:  # noqa: BLE001
            log.exception("带货队列任务 %s 异常", jid)
            self.job_store.mutate(jid, lambda j, e=str(exc): (
                j.__setitem__("status", "failed"),
                j.__setitem__("error", e),
            ))
            return
        finally:
            # 整条链跑完或暂停后才关闭浏览器页面并释放账号（任务内各镜全程复用同一页！）
            try:
                self.engine.close_current_page()
            except Exception:
                pass
            if cur_acc:
                self.account_pool.release(cur_acc.get("id"))
            self.clear_proxy_fn()
            shutil.rmtree(tmp_dir, ignore_errors=True)

        # 所有分镜处理完毕 → 逐镜 TTS 配音 + FFmpeg 慢放拉齐 + 烧录整句字幕 + 合成成片
        try:
            self.job_store.mutate(jid, lambda j: j.__setitem__("status", "composing"))
            job = self.job_store.get(jid)
            if not job:
                return
            active_shots = [s for s in job["shots"] if s.get("status") in ("done", "degraded") and s.get("video_url")]
            if not active_shots:
                raise RuntimeError("没有可用的有效分镜可合成成片")

            compose_inputs = []
            for idx, s in enumerate(job["shots"]):
                if s.get("status") not in ("done", "degraded") or not s.get("video_url"):
                    continue
                vo = (s.get("voiceover") or "").strip()
                a_url = s.get("audio_url") or ""
                a_dur = float(s.get("audio_duration") or 0.0)
                if vo and not a_url:
                    tts_res = asyncio.run(synthesize_tts(vo, job.get("voice") or "xiaoxiao", self.cfg.media_dir))
                    a_url = self.media_url_fn(tts_res["filename"])
                    a_dur = tts_res["duration_sec"]
                    self.job_store.mutate(jid, lambda j, i=idx, fn=tts_res["filename"], u=a_url, d=a_dur: (
                        j["shots"][i].__setitem__("audio_filename", fn),
                        j["shots"][i].__setitem__("audio_url", u),
                        j["shots"][i].__setitem__("audio_duration", d),
                    ))
                compose_inputs.append({
                    "video_url": s["video_url"],
                    "audio_url": a_url or None,
                    "audio_duration": a_dur or None,
                    "duration": float(s.get("duration") or 5.0),
                    "subtitle": vo,
                })

            composed = compose_ecommerce_video(
                compose_inputs,
                self.cfg.media_dir,
                aspect_ratio=job.get("aspect_ratio") or "9:16",
                transition=job.get("transition") or "cut",
                bgm_url=job.get("bgm_url") or None,
                bgm_volume=float(job.get("bgm_volume") or 0.12),
            )
            final_url = self.media_url_fn(composed["filename"])
            final_frames = extract_video_frames(composed["path"], self.cfg.media_dir, prefix=f"final_{jid[:8]}")
            final_frame_urls = [
                {"filename": fr["filename"], "url": self.media_url_fn(fr["filename"]), "timestamp": fr["timestamp"]}
                for fr in final_frames
            ]
            total_el = round(time.monotonic() - t_job_start, 1)
            self.job_store.mutate(jid, lambda j: (
                j.__setitem__("status", "completed"),
                j.__setitem__("final_video_filename", composed["filename"]),
                j.__setitem__("final_video_url", final_url),
                j.__setitem__("final_duration_sec", composed["duration_sec"]),
                j.__setitem__("final_frames", final_frame_urls),
                j.__setitem__("finished_at", time.time()),
                j.__setitem__("total_elapsed_sec", round((j.get("total_elapsed_sec") or 0) + total_el, 1)),
            ))
        except Exception as exc:  # noqa: BLE001
            log.exception("带货成片合成 %s 失败", jid)
            self.job_store.mutate(jid, lambda j, e=str(exc): (
                j.__setitem__("status", "failed"),
                j.__setitem__("error", f"成片合成失败：{e}"),
            ))

    def handle_human_action(self, jid: str, shot_index: int, action: str) -> dict[str, Any]:
        """人工三选一质检处置：retry（再重生）/ degrade_kenburns（原图慢推降级）/ skip（弃镜）。"""
        job = self.job_store.get(jid)
        if not job:
            raise ValueError("任务不存在")
        shots = job.get("shots") or []
        if shot_index < 0 or shot_index >= len(shots):
            raise ValueError("分镜索引无效")
        shot = shots[shot_index]
        act = (action or "").strip().lower()
        if act == "retry":
            updated = self.job_store.mutate(jid, lambda j: (
                j["shots"][shot_index].__setitem__("status", "pending"),
                j["shots"][shot_index].__setitem__("error", ""),
                j.__setitem__("status", "queued"),
                j.__setitem__("error", ""),
            ))
            self.start_job(jid)
            return updated or job
        if act == "degrade_kenburns":
            src_img = (shot.get("keyframe_url") or shot.get("ref_image_url") or "").strip()
            if not src_img:
                raise ValueError("该镜缺少可用的原图或首帧定妆图，无法慢推降级")
            kb = render_kenburns_clip(src_img, float(shot.get("duration") or 5.0), self.cfg.media_dir, job.get("aspect_ratio") or "9:16")
            kb_url = self.media_url_fn(kb["filename"])
            updated = self.job_store.mutate(jid, lambda j: (
                j["shots"][shot_index].__setitem__("status", "degraded"),
                j["shots"][shot_index].__setitem__("video_filename", kb["filename"]),
                j["shots"][shot_index].__setitem__("video_url", kb_url),
                j["shots"][shot_index].__setitem__("error", ""),
                j.__setitem__("status", "queued"),
                j.__setitem__("error", ""),
            ))
            self.start_job(jid)
            return updated or job
        if act == "skip":
            updated = self.job_store.mutate(jid, lambda j: (
                j["shots"][shot_index].__setitem__("status", "skipped"),
                j["shots"][shot_index].__setitem__("error", ""),
                j.__setitem__("status", "queued"),
                j.__setitem__("error", ""),
            ))
            self.start_job(jid)
            return updated or job
        raise ValueError("未知操作，仅支持 retry / degrade_kenburns / skip")
