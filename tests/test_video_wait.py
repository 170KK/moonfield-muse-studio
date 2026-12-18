"""Run with python tests/test_video_wait.py. No network, accounts or browser."""
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pool"))
import engine


class VideoWaitTest(unittest.TestCase):
    def wait(self, text, *, ready=None, options=(), timeout=180, cover=False, followup=False, progress=None, player=None):
        clock = SimpleNamespace(now=0.0)
        clock.time = lambda: clock.now
        clock.sleep = lambda seconds: setattr(clock, "now", clock.now + seconds)
        waiter = object.__new__(engine.MuseEngine)
        waiter._scroll_bottom = lambda: None
        waiter._open_turn_video = player or (lambda followup: None)
        waiter._capture_thread_meta = lambda: {"thread_url": "/thread/test", "reply_text": text}
        waiter.page = SimpleNamespace(js=lambda script: json.dumps({
            "cnt": 1, "txt": text, "opts": options, "path": "/thread/test",
            "href": "https://muse.ai/thread/new" if clock.now < 3 else "https://muse.ai/thread/mockvideo?view=1",
        }) if "JSON.stringify" in script else False)

        def attachments():
            if ready and clock.now >= ready:
                return [{"tid": "video", "vSrc": "blob:new", "afterLastUser": True, "w": 1280, "h": 720}]
            if cover:
                return [{"tid": "video", "src": "blob:cover", "w": 1280, "h": 720}]
            return []

        waiter.attachments = attachments
        with patch.object(engine, "time", clock):
            return waiter._wait_attachment("", timeout, "video", is_followup=followup, on_progress=progress)

    def test_thread_available_before_video(self):
        threads = []
        def progress(pct, stage_text, thread_url=""):
            if thread_url:
                threads.append(thread_url)
        self.assertIsNone(self.wait("收到，按要求处理。", timeout=25, progress=progress))
        self.assertEqual(threads, ["https://muse.ai/thread/mockvideo"])

    def test_late_video(self):
        for text in ("已收到这张参考图，按你锁定的 10 秒、16:9、30fps、三镜头卡点结构直接生成，不使用历史素材。",
                     "素材已接收，将按要求处理。", "视频已生成，等待附件。"):
            with self.subTest(text=text):
                self.assertEqual(self.wait(text, ready=125)["vSrc"], "blob:new")

    def test_followup(self):
        self.assertEqual(self.wait("收到，马上处理。", ready=105, followup=True)["vSrc"], "blob:new")

    def test_lazy_video_player(self):
        def open_player(followup):
            self.assertTrue(followup)
            return {"vSrc": "blob:movie", "tid": "video-player"}
        result = self.wait("生成好了", cover=True, followup=True, player=open_player)
        self.assertEqual(result["vSrc"], "blob:movie")

    def test_real_confirmation(self):
        for text, options in (("请确认是否继续", []), ("选择画幅", ["横屏", "竖屏"])):
            with self.assertRaises(engine.MuseNeedInputError) as caught:
                self.wait(text, options=options, timeout=20)
            self.assertTrue(caught.exception.options)

    def test_failure(self):
        with self.assertRaises(engine.MuseModelRefusalError) as caught:
            self.wait("视频生成失败，请重新尝试。", timeout=25)
        self.assertNotIsInstance(caught.exception, engine.MuseNeedInputError)

    def test_deadline(self):
        for cover in (False, True):
            self.assertIsNone(self.wait("收到，按要求处理。", cover=cover, timeout=120))


if __name__ == "__main__":
    unittest.main()
