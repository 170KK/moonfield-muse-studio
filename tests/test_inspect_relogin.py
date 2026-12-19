"""Isolated account recovery checks. No browser or real account needed."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pool"))
with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, MUSE2API_HOME=home):
    import app


class InspectReloginTest(unittest.TestCase):
    def setUp(self):
        self.store = self.enterContext(patch.object(app, "store"))
        self.account = dict(id="one", vm_id="original", ok=False)
        self.store.get_account.return_value = self.account
        self.probe = dict(ok=True, vm_id="original", cookies={"test": "fixture"})

    def test_original_and_rotated_workspace(self):
        for vm in ("original", "new"):
            self.probe.update(vm_id=vm, replaced_vm_id="original" if vm == "new" else None)
            self.assertEqual(app._restore_account("one", self.account, self.probe), "done")
            call = self.store.update_account.call_args
            self.assertEqual(call.args, ("one",))
            self.assertTrue(call.kwargs["ok"])
            self.assertNotIn("enabled", call.kwargs)
            self.assertEqual(call.kwargs["vm_id"], vm)
        self.store.upsert_account.assert_not_called()

    def test_wrong_login_only_changes_note(self):
        self.probe.update(vm_id="other")
        self.assertEqual(app._restore_account("one", self.account, self.probe), "mismatch")
        self.assertEqual(set(self.store.update_account.call_args.kwargs), {"note"})

    def test_unverified(self):
        for change in (dict(ok=False), dict(vm_id=None), dict(cookies={})):
            self.assertEqual(app._restore_account("one", self.account, self.probe | change), "waiting")
        self.store.update_account.assert_not_called()

    def test_inspect_routes(self):
        with patch.object(app, "_start_popup_login") as login, patch.object(app, "_open_inspect_window") as view, \
                patch("threading.Thread"), patch.dict(app._POPUP_LOGIN_STATE, port=0):
            self.assertTrue(app.inspect_account("one")["relogin"])
            login.assert_called_once_with({}, self.account)
            self.account["ok"] = True
            app.inspect_account("one")
            view.assert_called_once_with("one")

    def test_status_read_does_not_start_another_probe(self):
        with patch.dict(app._POPUP_LOGIN_STATE, result={"status": "verifying"}), \
                patch.object(app, "_poll_popup_login") as probe:
            self.assertEqual(app.popup_login_status()["status"], "verifying")
            probe.assert_not_called()

    def test_background_watch_without_admin_page(self):
        with patch.dict(app._POPUP_LOGIN_STATE, profile="test"), patch("time.sleep") as sleep, \
                patch.object(app, "_poll_popup_login", side_effect=[{"status":"waiting"}, {"status":"done"}]):
            app._watch_popup_login("test")
            self.assertEqual(app.popup_login_status()["status"], "done")
            self.assertLess(sleep.call_args.args[0], 1)

    def test_known_account_skips_other_accounts(self):
        self.store.accounts = [self.account, {"id":"legacy"}]
        with patch.object(app.engine, "renew_session_http", return_value=self.probe), \
                patch.object(app, "_backfill_missing_account_vm_ids") as backfill, \
                patch.object(app, "_load_net_settings", return_value={}):
            self.assertTrue(app._probe_cookies_identity({})["ok"])
            backfill.assert_not_called()


if __name__ == "__main__":
    unittest.main()
