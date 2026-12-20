"""Offline checks for the generation browser. No user profiles or services."""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

POOL = Path(__file__).resolve().parents[1] / "pool"
sys.path.insert(0, str(POOL))
from config import Config
from engine import MuseEngine, MuseGenerationError


@unittest.skipUnless(os.name == "nt", "Windows process ownership")
class BrowserLifecycleTest(unittest.TestCase):
    def test_port_owner_is_not_adopted(self):
        with socket.socket() as listener, tempfile.TemporaryDirectory() as root:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            engine = MuseEngine(Config(base_dir=root, profile_root=root, cdp_port=listener.getsockname()[1]))
            with patch("engine.subprocess.Popen") as launch, self.assertRaises(MuseGenerationError):
                engine.start()
            launch.assert_not_called()
            self.assertIsNone(engine.browser)

    def test_owner_exit_releases_only_job_child(self):
        # The owner exits without calling stop(), like a forcibly stopped pool.
        import _winapi
        script = """
import os, subprocess, sys
from engine import _windows_browser_job
proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(15)'],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
job = _windows_browser_job(proc)
print(proc.pid, flush=True)
sys.stdin.readline()
os._exit(0)
"""
        with subprocess.Popen([sys.executable, "-c", script], cwd=POOL, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True) as owner:
            child = int(owner.stdout.readline())
            handle = _winapi.OpenProcess(0x100000, False, child)  # SYNCHRONIZE
            try:
                self.assertEqual(_winapi.WaitForSingleObject(handle, 0), _winapi.WAIT_TIMEOUT)
                owner.communicate("\n", timeout=5)
                self.assertEqual(_winapi.WaitForSingleObject(handle, 5000), _winapi.WAIT_OBJECT_0)
            finally:
                _winapi.CloseHandle(handle)


if __name__ == "__main__":
    unittest.main()
