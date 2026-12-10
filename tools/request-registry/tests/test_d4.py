import datetime as dt
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import registry


class DisappearingProjectDirectoryTests(unittest.TestCase):
    def test_public_collector_skips_directory_that_disappears_during_scan(self):
        start = dt.datetime(2026, 10, 21, tzinfo=dt.timezone.utc)
        message_time = start + dt.timedelta(hours=2)
        end = start + dt.timedelta(hours=3)

        with tempfile.TemporaryDirectory() as directory:
            projects = Path(directory)
            vanishing = projects / "vanishing"
            vanishing.mkdir()
            stable = projects / "stable"
            stable.mkdir()
            transcript = stable / "session.jsonl"
            transcript.write_text(
                json.dumps({
                    "type": "user",
                    "timestamp": message_time.isoformat(),
                    "message": {"content": "Trova un ristorante tranquillo a Roma"},
                }) + "\n",
                encoding="utf-8",
            )
            modified = message_time.timestamp()
            os.utime(transcript, (modified, modified))
            original_scandir = os.scandir

            def race_scandir(path):
                if Path(path) == vanishing:
                    raise FileNotFoundError("project directory disappeared")
                return original_scandir(path)

            with patch.object(registry, "PROJECTS", projects), patch.object(
                registry.os, "scandir", race_scandir
            ):
                stats = registry.new_stats()
                messages = registry.collect_claude(start, end, stats)

        self.assertEqual(["Trova un ristorante tranquillo a Roma"], [item["text"] for item in messages])
        self.assertEqual(1, stats["discarded_by_reason"]["project_directory_unavailable"])


if __name__ == "__main__":
    unittest.main()
