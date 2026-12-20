"""Offline video recovery. Never connect to a user account."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pool"))
with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, MUSE2API_HOME=home):
    import app


class RetrievalTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.task = dict(id="original", account="one", kind="video", status="failed",
                         api_prompt="original prompt", thread_url="https://muse.ai/thread/first")
        self.store = MagicMock()
        self.store.get_task.return_value = self.task
        self.store.update_task.side_effect = lambda tid, **kw: self.task.update(kw)
        self.enterContext(patch.object(app, "store", self.store))
        self.enterContext(patch.object(app, "CFG", media_dir=self.tmp.name))
        self.engine = MagicMock()
        self.engine.cfg.media_dir = self.tmp.name
        self.engine.attachments.return_value = []
        self.engine.page.js.return_value = {"url": self.task["thread_url"], "text": self.task["api_prompt"]}

    def read(self):
        return app.MuseEngine.retrieve_video(self.engine, {"id": "one", "cookies": {}},
                                             self.task["thread_url"], self.task["api_prompt"], 1)

    def test_original_only_never_sends(self):
        self.engine._open_turn_video.return_value = {"vSrc": "blob:example"}
        data = bytes.fromhex("000000186674797069736f6d")
        self.engine.extract_bytes.return_value = data, "video/mp4", ""
        result = self.read()
        self.assertEqual((Path(self.tmp.name) / result["filename"]).read_bytes(), data)
        self.engine._send.assert_not_called()
        self.engine._click_send.assert_not_called()

    def test_changed_turn_is_rejected(self):
        self.engine.page.js.return_value["text"] = "another prompt"
        with self.assertRaises(app.MuseGenerationError):
            self.read()
        self.engine._open_turn_video.assert_not_called()

    def test_new_thread_cannot_be_recovered(self):
        self.task["thread_url"] = "https://muse.ai/thread/new"
        with self.assertRaises(app.HTTPException):
            app.retrieve_video("original")

    def test_duplicate_requests_and_completed_file(self):
        with patch.object(app.threading, "Thread") as worker, patch.object(app, "_run_generation") as run:
            app.retrieve_video("original")
            app.retrieve_video("original")
            worker.assert_called_once()
            run.return_value = {"filename": "one.mp4", "size": 1, "kind": "video"}, "one"
            (Path(self.tmp.name) / "one.mp4").write_bytes(b"x")
            worker.call_args.kwargs["target"]()
            self.assertEqual(run.call_args.args[1], "retrieve")
            self.assertEqual(run.call_args.kwargs["account_id"], "one")
            self.assertEqual(app.get_video("original")["status"], "completed")
            app.retrieve_video("original")
            worker.assert_called_once()
            (Path(self.tmp.name) / "one.mp4").unlink()
            self.assertTrue(app.get_video("original")["recoverable"])
            self.store.create_task.assert_not_called()

    def test_submitted_video_does_not_retry_other_account(self):
        def submit(*args, **kwargs):
            kwargs["on_progress"](20, "sent")
            raise app.MuseGenerationError("interrupted")
        with patch.object(app, "ACCOUNT_POOL") as pool, patch.object(app, "engine") as engine, \
                patch.object(app, "_renew_and_persist", return_value=None):
            pool.acquire.return_value = {"id": "one", "cookies": {}}
            engine.generate.side_effect = submit
            with self.assertRaisesRegex(app.MuseGenerationError, "interrupted"):
                app._run_generation_locked("test", "video", 60, queue_timeout=1)
            pool.acquire.assert_called_once()
            engine.generate.assert_called_once()

    def test_same_prefix_is_not_enough(self):
        self.engine.page.js.return_value["text"] = self.task["api_prompt"] + " added later"
        with self.assertRaises(app.MuseGenerationError):
            self.read()
        self.engine.extract_bytes.assert_not_called()
