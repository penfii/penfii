"""What `scenarios.py` gives a real client, checked with stand-ins for the clients (no model):
`python3 -m unittest discover -s tools/mcp-bench`."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import scenarios  # noqa: E402

STAND_IN = """#!{python}
import json, os, sys
json.dump({{"argv": sys.argv[1:], "env": sorted(os.environ)}}, open({seen!r}, "w"))
print({answer!r})
"""


class Clients(unittest.TestCase):
    def run_client(self, client, answer):
        with tempfile.TemporaryDirectory() as directory:
            seen, command = Path(directory) / "seen.json", Path(directory) / client
            command.write_text(STAND_IN.format(python=sys.executable, seen=str(seen), answer=answer))
            command.chmod(0o700)
            environment = {f"{client.upper()}_BIN": str(command), "CLAUDE_EFFORT": "high", "CLAUDECODE": "1",
                           "CLAUDE_CODE_MESSAGING_TOKEN": "x", "CLAUDE_CONFIG_DIR": directory,
                           "CLAUDE_CODE_OAUTH_TOKEN": "not-a-token"}
            with mock.patch.dict(os.environ, environment):
                run = getattr(scenarios, f"{client}_client")
                try:
                    result = run("prompt", "http://127.0.0.1:1/mcp", "secret-token", None)
                except Exception as error:
                    result = error
            return result, json.loads(seen.read_text())

    def test_claude_keeps_no_session_and_inherits_nothing_of_a_calling_session(self):
        answer = json.dumps({"type": "result", "result": "ok", "usage": {}})
        result, seen = self.run_client("claude", answer)
        self.assertEqual(result[0], "ok")
        for flag in ("--strict-mcp-config", "--no-session-persistence", "--setting-sources"):
            self.assertIn(flag, seen["argv"])
        self.assertNotIn("secret-token", " ".join(seen["argv"]))
        for name in ("CLAUDE_EFFORT", "CLAUDECODE", "CLAUDE_CODE_MESSAGING_TOKEN"):
            self.assertNotIn(name, seen["env"])
        for name in ("CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"):
            self.assertIn(name, seen["env"])

    def test_a_usage_limit_is_not_a_failed_run(self):
        answers = {
            "claude": json.dumps({"type": "result", "is_error": True, "result": "You've hit your weekly limit"}),
            "codex": json.dumps({"type": "turn.failed", "error": {"message": "Your workspace is out of credits."}}),
        }
        for client, answer in answers.items():
            result, seen = self.run_client(client, answer)
            self.assertIsInstance(result, scenarios.UsageLimit, client)
        self.assertIn("--ephemeral", seen["argv"])
        self.assertIn("--ignore-user-config", seen["argv"])


if __name__ == "__main__":
    unittest.main()
