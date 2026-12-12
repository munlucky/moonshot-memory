"""Synthetic orchestration tests. Never start an ai-memory executable."""
from contextlib import nullcontext, redirect_stdout
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import replay


class ProductDriver(unittest.TestCase):
    def test_invalid_artifact_options_stop_before_replay(self):
        for args in (["--sha256="], ["--sha256", "a" * 64], ["--ai-memory", "fixture"],
                     ["--ai-memory-zip", "fixture", "--sha256="]):
            with self.subTest(args=args):
                result = subprocess.run([sys.executable, "-B", replay.__file__, *args],
                                        capture_output=True, timeout=10)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stdout, b"")
                self.assertIn(b"--sha256", result.stderr)

    def test_api_enabled_only_on_isolated_loopback_server(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp, \
                patch.object(subprocess, "check_output", return_value="ai-memory 3.7.4"), \
                patch.object(subprocess, "Popen") as start, \
                patch.object(replay.socket, "create_connection") as connect, redirect_stdout(StringIO()):
            base = Path(temp)
            binary = base / "fixture"
            start.return_value.__enter__.return_value.poll.return_value = None
            with replay.server(binary, base, base / "A") as env:
                host, port = connect.call_args.args[0]
                self.assertEqual(host, "127.0.0.1")
                self.assertGreater(port, 0)
                bind = f"{host}:{port}"
                self.assertEqual(env["AI_MEMORY_SERVER_URL"], "http://" + bind)
                self.assertEqual(env["AI_MEMORY_HOME"], str(base / "A-home"))
                self.assertEqual(start.call_args.args[0], [
                    binary, "serve", "--transport", "http", "--bind", bind, "--enable-api",
                    "--no-watcher", "--workspace", "default", "--project", "p0", "--mcp-tool-profile", "full"])

    def test_zip_digest_before_extraction_and_only_root_binary(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            base = Path(temp)
            archive = base / "release.zip"
            with ZipFile(archive, "w") as release:
                release.writestr("ai-memory.exe", b"fixture only")
                release.writestr("hooks/ai-memory.exe", b"wrong binary")
                release.writestr("other.cmd", b"not requested")
            with self.assertRaisesRegex(RuntimeError, "ZIP SHA-256 mismatch"):
                replay.verified_windows_binary(base, archive, sha256(b"fixture only").hexdigest())
            self.assertEqual(list(base.iterdir()), [archive])
            with redirect_stdout(StringIO()):
                binary = replay.verified_windows_binary(base, archive, sha256(archive.read_bytes()).hexdigest())
            self.assertEqual(binary.read_bytes(), b"fixture only")
            self.assertEqual(set(base.iterdir()), {binary, archive})

    def test_nested_binary_alone_is_rejected(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            base = Path(temp)
            archive = base / "release.zip"
            with ZipFile(archive, "w") as release:
                release.writestr("other/ai-memory.exe", b"wrong binary")
            with self.assertRaisesRegex(RuntimeError, "one root"):
                replay.verified_windows_binary(base, archive, sha256(archive.read_bytes()).hexdigest())
            self.assertEqual(list(base.iterdir()), [archive])

    def test_failed_cancel_preserves_other_observations(self):
        output = StringIO()
        phases = []
        original_run = subprocess.run
        binary = Path(__file__).resolve()
        digest = sha256(binary.read_bytes()).hexdigest()

        def simulate(args, **kwargs):
            if args[0] == binary:
                self.assertEqual(args[1:], ["check-diff", "--base", "HEAD", "--json",
                                            "--workspace", "default", "--project", "p0"])
                changed = "check-diff" in phases
                phases.append("check-diff")
                result = {"changed_files": ["cache.cjs"] if changed else [],
                          "matches": [{"path": "notes/p0.md",
                                       "matched_source_files": ["cache.cjs"]}] if changed else []}
            elif args[0] == "node" and isinstance(args[1], Path) and args[1].name == "product.mjs":
                phase = args[2]
                phases.append(phase)
                if phase == "cancel":
                    return subprocess.CompletedProcess(args, 1, b"", b"fixture-error-details")
                result = {
                    "write": {"samePage": True, "bodyVisible": True},
                    "handoffs": {"ids": ["private-id-a", "private-id-b"], "bothListedTwice": True},
                    "reopen": {"onlyT1": False, "historyRetained": True},
                    "receiver": {"samePage": True, "claimVisible": True},
                }[phase]
            else:
                return original_run(args, **kwargs)
            return subprocess.CompletedProcess(args, 0, json.dumps(result).encode(), b"")

        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp, redirect_stdout(output), \
                patch.object(replay, "server", side_effect=lambda *_: nullcontext({})), \
                patch.object(subprocess, "run", side_effect=simulate):
            with self.assertRaisesRegex(RuntimeError, "ai-memory interrupted: cancel"):
                replay.exercise_product(Path(temp), binary, digest)
        self.assertEqual(phases, ["write", "check-diff", "check-diff", "handoffs",
                                  "cancel", "reopen", "receiver"])
        log = output.getvalue()
        self.assertIn('"source_matched": false', log)
        self.assertIn('"source_matched": true', log)
        self.assertIn("cancel INTERRUPTED", log)
        self.assertIn("repeat cancel NOT_RUN", log)
        self.assertNotIn("private-id", log)
        self.assertNotIn("fixture-error-details", log)

    def test_hash_mismatch_stops_before_startup(self):
        with patch.object(replay, "server") as server:
            with self.assertRaisesRegex(RuntimeError, "SHA-256 mismatch"):
                replay.exercise_product(Path.cwd(), Path(__file__), "0" * 64)
            server.assert_not_called()


if __name__ == "__main__":
    unittest.main()
