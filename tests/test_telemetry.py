import json, sys, time, unittest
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


if __name__ == "__main__":
    unittest.main()
