"""Run with python tests/test_popup_login.py. Uses no real browser or account."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pool"))


class PopupLoginTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        with patch.dict(os.environ, MUSE2API_HOME=home.name):
            import app
        self.app = app
        self.enterContext(patch.object(app.CFG, "base_dir", home.name))
        self.enterContext(patch.dict(app._POPUP_LOGIN_STATE, port=0, proc=None, profile=""))

    def test_missing_browser_path(self):
        with patch.object(self.app.CFG, "chromium", "missing-browser-test.exe"), \
                patch("config._detect_chromium", return_value=sys.executable):
            self.assertEqual(self.app._resolve_visible_browser(), sys.executable)

    def test_fallback_has_own_profile(self):
        app = self.app
        with patch("threading.Thread"), patch.object(app, "_resolve_visible_browser", return_value="first.exe"), \
                patch("config._detect_chromium", return_value="second.exe"), \
                patch.object(app, "_load_net_settings", return_value={}), \
                patch.object(app, "_spawn_desktop_chrome", side_effect=[app.HTTPException(500), None]) as spawn:
            self.assertTrue(app.popup_login_start({})["ok"])
            first, second = [call.args[0] for call in spawn.call_args_list]
            self.assertEqual([first[0], second[0]], ["first.exe", "second.exe"])
            self.assertNotEqual(first[1], second[1])

    def test_disconnected_is_not_waiting_for_user(self):
        self.app._POPUP_LOGIN_STATE.update(port=1234, ts=self.app.time.time())
        with patch("requests.Session.get", side_effect=ConnectionError):
            self.assertTrue(self.app._poll_popup_login()["error"])


if __name__ == "__main__":
    unittest.main()
