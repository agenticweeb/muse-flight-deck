import json, sys, tempfile, time, unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent / "hooks"))
import telemetry_format as tf


class Denylist(unittest.TestCase):
    def test_denied_names(self):
        for name in (".env", ".env.local", "api_token.txt", "my-secret.md",
                     "id_rsa", "cert.pem", "key.key", "credentials.json",
                     "auth.json", ".npmrc", "session-cookie.txt", "passwords.csv"):
            self.assertTrue(tf.DENY.search(name), name)

    def test_clean_names_pass(self):
        for name in ("index.ts", "README.md", "flight-deck.png", "main.py"):
            self.assertFalse(tf.DENY.search(name), name)

    def test_clean_str_blanks_secret_values(self):
        self.assertEqual(tf.clean_str("token=abc", 64), "")
        self.assertEqual(tf.clean_str("building dashboard", 64), "building dashboard")
        self.assertEqual(tf.clean_str(123, 64), "")


class AgentStatus(unittest.TestCase):
    def test_allowlist_and_status_age(self):
        now = time.time()
        payload = {"run_id": "r1", "phase": "build", "step": "fixing",
                   "waiting_on": "", "state": "running",
                   "started_at": int(now) - 60, "api_key": "nope", "extra": "x"}
        with mock.patch.object(Path, "read_text", return_value=json.dumps(payload)), \
             mock.patch.object(Path, "stat") as st:
            st.return_value.st_mtime = now - 42
            agent = tf.agent_status(now)
        self.assertEqual(agent["run_id"], "r1")
        self.assertEqual(agent["status_age_s"], 42)
        self.assertNotIn("api_key", agent)
        self.assertNotIn("extra", agent)

    def test_missing_status_is_empty(self):
        with mock.patch.object(Path, "read_text", side_effect=OSError):
            self.assertEqual(tf.agent_status(), {})


class Procs(unittest.TestCase):
    def test_parse_and_drop_denied_comm(self):
        raw = ("PID %CPU %MEM ELAPSED S COMMAND\n"
               "1 1.0 0.1 00:10 S python3\n"
               "2 2.0 0.2 00:20 R token-agent\n")
        rows = tf.procs(raw)
        self.assertEqual([r["comm"] for r in rows], ["python3"])

    def test_noise_filtered_and_duplicates_grouped(self):
        raw = ("PID %CPU %MEM ELAPSED S COMMAND\n"
               "1 5.0 1.0 00:10 S chrome\n"
               "2 3.0 1.0 00:10 S chrome\n"
               "3 9.0 0.1 00:10 S kworker/0:1H\n"
               "4 8.0 0.1 00:10 S migration/2\n"
               "5 0.0 0.1 00:10 S systemd\n"
               "6 2.0 0.5 00:10 S python3\n")
        rows = tf.procs(raw)
        self.assertEqual([r["comm"] for r in rows], ["chrome", "python3"])
        self.assertEqual(rows[0]["pcpu"], 8.0)
        self.assertEqual(rows[0]["script"], "chrome x2")
        self.assertEqual(rows[1]["script"], "python3")




class TailAndCache(unittest.TestCase):
    def test_tail_lines_reads_only_tail(self):
        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as fh:
            for i in range(5000):
                fh.write(json.dumps({"i": i}) + "\n")
            name = fh.name
        lines, size = tf._tail_lines(name, nbytes=4096)
        self.assertLess(len(lines), 500)
        self.assertEqual(json.loads(lines[-1])["i"], 4999)
        self.assertGreater(size, 4096)

    def test_files_returns_hot_files_with_ages(self):
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / "hot.txt").write_text("x")
            with mock.patch.object(tf, "WS", Path(td)), \
                 mock.patch.object(tf, "_cache_get", return_value=None), \
                 mock.patch.object(tf, "_cache_put", return_value=None):
                rows = tf.files()
        self.assertTrue(rows)
        for r in rows:
            self.assertIn("path", r)
            self.assertGreaterEqual(r["age_s"], 0)
            self.assertFalse(tf.DENY.search(r["path"]))

    def test_snap_marks_formatter_ok(self):
        with tempfile.TemporaryDirectory() as td:
            for n in ("quant-trading-os", "muse-flight-deck", "muse-operator-os"):
                (Path(td) / n).mkdir()
            with mock.patch.object(tf, "WS", Path(td)):
                snap = tf.snap()
        self.assertEqual(snap["formatter"], "ok")

if __name__ == "__main__":
    unittest.main()

class CacheHardening(unittest.TestCase):
    def test_cache_write_atomic_and_600(self):
        import os, stat
        with tempfile.TemporaryDirectory() as td:
            cache = Path(td) / "cache.json"
            with mock.patch.object(tf, "CACHE_FILE", cache):
                tf._cache_put("k", {"v": 1})
                self.assertEqual(json.loads(cache.read_text())["k"]["value"], {"v": 1})
                self.assertEqual(stat.S_IMODE(os.stat(cache).st_mode), 0o600)
                self.assertFalse(list(Path(td).glob("*.tmp")))

    def test_empty_files_result_not_cached(self):
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.object(tf, "WS", Path(td)), \
                 mock.patch.object(tf, "_cache_get", return_value=None), \
                 mock.patch.object(tf, "_cache_put") as put:
                rows = tf.files()
            self.assertEqual(rows, [])
            put.assert_not_called()

    def test_failed_repo_not_cached(self):
        with mock.patch.object(tf, "_cache_get", return_value=None), \
             mock.patch.object(tf, "_repo_state_uncached",
                               return_value={"head": None, "dirty": None}), \
             mock.patch.object(tf, "_cache_put") as put:
            tf.repo_state("nope")
        put.assert_not_called()
