import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import registry


class PartialBatchCacheTests(unittest.TestCase):
    def test_completed_batches_are_cached_before_later_batch_fails(self):
        messages = [
            {
                "msg_id": "msg-" + str(index),
                "text": "Richiesta concreta numero " + str(index) + " da conservare",
            }
            for index in range(9)
        ]

        with tempfile.TemporaryDirectory() as directory:
            cache_path = Path(directory) / "llm.jsonl"
            calls = []

            def fake_provider(provider, batch, usage):
                message_ids = [message["msg_id"] for message, _ in batch]
                calls.append((provider[0], message_ids))
                if message_ids == ["msg-8"]:
                    raise RuntimeError(provider[0] + ": simulated failure")
                items = [
                    {
                        "i": item["i"],
                        "author": "owner",
                        "type": "request",
                        "text": "Registra richiesta numero " + str(item["i"]),
                    }
                    for _, item in batch
                ]
                return {"items": items}, provider[1]

            with patch.object(registry, "CACHE", cache_path), patch.object(
                registry, "call_provider", side_effect=fake_provider
            ):
                with self.assertRaises(registry.ExtractionFailure):
                    registry.extract_items(messages, registry.new_stats())

            entries = [
                json.loads(line)
                for line in cache_path.read_text(encoding="utf-8").splitlines()
            ]

        expected_keys = {
            registry.cache_key(registry.cache_text(message), registry.GEMINI_MODEL, 4)
            for message in messages[:8]
        }
        self.assertEqual(8, len(entries))
        self.assertEqual(expected_keys, {entry["key"] for entry in entries})
        self.assertEqual(
            [
                ("gemini", ["msg-0", "msg-1", "msg-2", "msg-3"]),
                ("gemini", ["msg-4", "msg-5", "msg-6", "msg-7"]),
                ("gemini", ["msg-8"]),
                ("groq", ["msg-8"]),
            ],
            calls,
        )


if __name__ == "__main__":
    unittest.main()
