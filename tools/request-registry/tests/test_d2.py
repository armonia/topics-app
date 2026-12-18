import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import registry


class EmptyBatchCacheTests(unittest.TestCase):
    def test_short_message_with_old_empty_cache_is_retried_in_singleton_batch(self):
        short_message = "Volo economico per Lisbona"
        messages = [
            {"text": short_message},
            {"text": "Trova un ristorante tranquillo a Roma"},
        ]

        with tempfile.TemporaryDirectory() as directory:
            cache_path = Path(directory) / "llm.jsonl"
            old_key = hashlib.sha256(
                (
                    registry.PROMPT_VERSION + "\0" + registry.GEMINI_MODEL
                    + "\0" + registry.truncate_message(short_message)
                ).encode("utf-8")
            ).hexdigest()
            cache_path.write_text(
                json.dumps({"key": old_key, "model": registry.GEMINI_MODEL, "items": []}) + "\n",
                encoding="utf-8",
            )
            calls = []

            def fake_provider(provider, batch, usage):
                calls.append((provider[0], len(batch)))
                if len(batch) > 1:
                    return {"items": []}, provider[1]
                return {
                    "items": [{
                        "i": 0,
                        "author": "owner",
                        "type": "request",
                        "text": "Cerca voli economici per il Lisbona",
                    }]
                }, provider[1]

            with patch.object(registry, "CACHE", cache_path), patch.object(
                registry, "call_provider", side_effect=fake_provider
            ):
                extracted = registry.extract_items(messages, registry.new_stats())

        self.assertEqual("Cerca voli economici per il Lisbona", extracted[0][0]["text"])
        self.assertIn(("gemini", 2), calls)
        self.assertIn(("gemini", 1), calls)


if __name__ == "__main__":
    unittest.main()
