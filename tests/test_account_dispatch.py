"""Offline dispatch checks with a temporary account pool."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pool"))
with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, MUSE2API_HOME=home):
    import app


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.store = object.__new__(app.Store)
        self.bad = dict(id="old", enabled=True, ok=False, cookies={"fixture": "old"})
        self.good = dict(id="current", enabled=True, ok=True, cookies={"fixture": "current"})
        self.store.accounts = [self.bad, self.good]
        self.pool = app.AccountPoolManager(self.store)

    def test_warmup_never_reserves_generation_capacity(self):
        with patch.object(app, "GEN_LOCK") as gate, patch.object(app, "ACCOUNT_POOL") as accounts, patch.object(app, "engine") as engine:
            app._warmup_browser_sync()
            gate.acquire.assert_not_called()
            accounts.acquire.assert_not_called()
            engine.start.assert_called_once()
            engine.ensure_page.assert_not_called()

    def test_video_reuses_only_new_thread_for_selected_account(self):
        with patch.object(app, "engine") as engine:
            engine.page = None
            engine.ensure_page.side_effect = RuntimeError("stop before submit")
            for thread in (None, "https://muse.ai/thread/existing"):
                with self.assertRaisesRegex(RuntimeError, "stop before submit"):
                    app.MuseEngine.generate(engine, self.good["cookies"], "test", expect="video",
                                            account_id="current", thread_url=thread)
            engine.resume_chat_context.assert_called_once_with("current", self.good["cookies"], None)

    def test_busy_account_waits_instead_of_using_failed_account(self):
        self.pool.mark_busy("current")
        with patch.object(self.pool.cond, "wait", side_effect=lambda **kw: self.pool.release("current")) as wait:
            chosen = self.pool.acquire(timeout=1, record_use=False)
        wait.assert_called_once()
        self.assertIs(chosen, self.good)
        self.assertNotIn("last_used", self.bad)

    def test_no_available_account_fails_without_waiting(self):
        self.good["enabled"] = False
        self.assertIsNone(self.store.pick_account(record_use=False))
        with self.assertRaises(app.MuseAuthError):
            self.pool.acquire(timeout=1, record_use=False)

    def test_capacity_can_be_shared_without_using_bad_account(self):
        self.pool.max_per_account = 2
        self.pool.mark_busy("current")
        self.assertIs(self.pool.acquire(record_use=False), self.good)

    def test_recovered_account_can_be_selected_again(self):
        self.bad["ok"] = True
        self.assertIs(self.store.pick_account(exclude_ids={"current"}, record_use=False), self.bad)


if __name__ == "__main__":
    unittest.main()
