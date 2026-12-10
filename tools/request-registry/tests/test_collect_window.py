import datetime as dt
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import registry


class ActiveTranscriptWindowTests(unittest.TestCase):
    def test_public_collector_keeps_in_window_message_from_active_transcript(self):
        start = dt.datetime(2026, 10, 21, tzinfo=dt.timezone.utc)
        message_time = start + dt.timedelta(hours=2)
        end = start + dt.timedelta(hours=3)

        with tempfile.TemporaryDirectory() as directory:
            projects = Path(directory)
            session = projects / "session"
            session.mkdir()
            transcript = session / "active.jsonl"
            transcript.write_text(
                json.dumps({
                    "type": "user",
                    "timestamp": message_time.isoformat(),
                    "message": {"content": "Volo economico per Lisbona"},
                }) + "\n",
                encoding="utf-8",
            )
            future = (end + dt.timedelta(hours=1)).timestamp()
            os.utime(transcript, (future, future))

            with patch.object(registry, "PROJECTS", projects):
                stats = registry.new_stats()
                messages = registry.collect_claude(start, end, stats)

        self.assertEqual(["Volo economico per Lisbona"], [item["text"] for item in messages])
        self.assertEqual(0, stats["files_skipped_mtime"]["claude"])


if __name__ == "__main__":
    unittest.main()
