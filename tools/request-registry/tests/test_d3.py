import contextlib
import datetime as dt
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import registry


class FrozenDateTime(dt.datetime):
    current = None

    @classmethod
    def now(cls, tz=None):
        value = cls.current
        if tz is None and value.tzinfo is not None:
            return value.replace(tzinfo=None)
        if tz is not None and value.tzinfo is None:
            return value.replace(tzinfo=tz)
        if tz is not None:
            return value.astimezone(tz)
        return value


class BootstrapCursorTests(unittest.TestCase):
    def test_failed_first_run_keeps_bootstrap_window_for_second_run(self):
        first_now = dt.datetime(2026, 10, 25, 12, 0, tzinfo=dt.timezone.utc)
        message_time = first_now - dt.timedelta(minutes=10)
        start = first_now - dt.timedelta(minutes=30)
        message_id = "message-1"

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            projects = root / "projects"
            session = projects / "project"
            session.mkdir(parents=True)
            transcript = session / "active.jsonl"
            transcript.write_text(
                json.dumps({
                    "type": "user",
                    "timestamp": message_time.isoformat(),
                    "uuid": message_id,
                    "message": {"content": "Registra questa richiesta concreta"},
                }) + "\n",
                encoding="utf-8",
            )
            modified = first_now.timestamp()
            os.utime(transcript, (modified, modified))

            state_path = root / "state.json"
            cache_path = root / "llm.jsonl"
            stats_path = root / "stats.json"
            registry_path = root / "registry.jsonl"
            calls = []
            replayed_ids = []
            succeed = [False]

            def fake_provider(provider, batch, usage):
                calls.append((provider[0], succeed[0]))
                if not succeed[0]:
                    raise RuntimeError(provider[0] + ": simulated failure")
                replayed_ids.extend(message["msg_id"] for message, _ in batch)
                return {"items": []}, provider[1]

            clock = SimpleNamespace(
                datetime=FrozenDateTime,
                timezone=dt.timezone,
                timedelta=dt.timedelta,
            )
            FrozenDateTime.current = first_now
            with patch.object(registry, "dt", clock), patch.object(
                registry, "PROJECTS", projects
            ), patch.object(registry, "STATE", state_path), patch.object(
                registry, "CACHE", cache_path
            ), patch.object(registry, "RUN_STATS", stats_path), patch.object(
                registry, "REGISTRY", registry_path
            ), patch.object(registry, "collect_topics", return_value=[]), patch.object(
                registry, "call_provider", side_effect=fake_provider
            ), patch.object(registry, "read_rules", return_value=[]), contextlib.redirect_stdout(
                io.StringIO()
            ), contextlib.redirect_stderr(io.StringIO()):
                first_result = registry.main(["run"])
                first_state = json.loads(state_path.read_text(encoding="utf-8"))
                succeed[0] = True
                FrozenDateTime.current = first_now + dt.timedelta(hours=2)
                second_result = registry.main(["run"])

        self.assertEqual(4, first_result)
        self.assertEqual(0, second_result)
        self.assertEqual(start.isoformat().replace("+00:00", "Z"), first_state["cursor"]["claude"]["ts"])
        self.assertEqual([message_id], replayed_ids)
        self.assertEqual([("gemini", False), ("groq", False), ("gemini", True)], calls)


class EmptyItemsHttpResponseTests(unittest.TestCase):
    def test_http_200_without_items_fails_through_response_validation_without_cache(self):
        now = dt.datetime.now(dt.timezone.utc)
        message = registry.make_message(
            "topics", "topics", "session", "msg-1", now.isoformat(),
            "Registra questa richiesta concreta",
        )
        payload = json.dumps({
            "choices": [{"message": {"content": "{}"}}],
        }).encode("utf-8")

        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc, traceback):
                return False

            def read(self):
                return payload

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state_path = root / "state.json"
            cache_path = root / "llm.jsonl"
            stats_path = root / "stats.json"
            registry_path = root / "registry.jsonl"
            with patch.object(registry, "STATE", state_path), patch.object(
                registry, "CACHE", cache_path
            ), patch.object(registry, "RUN_STATS", stats_path), patch.object(
                registry, "REGISTRY", registry_path
            ), patch.object(registry, "collect_claude", return_value=[message]), patch.object(
                registry, "collect_topics", return_value=[]
            ), patch.object(registry, "keychain_secret", return_value="offline-test-key"), patch.object(
                registry.urllib.request, "urlopen", side_effect=lambda *args, **kwargs: FakeResponse()
            ) as urlopen, patch.object(
                registry, "response_json", wraps=registry.response_json
            ) as response_json, patch.object(
                registry, "response_items", wraps=registry.response_items
            ) as response_items, contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(
                io.StringIO()
            ):
                result = registry.main(["run"])

        self.assertEqual(4, result)
        self.assertEqual(2, urlopen.call_count)
        self.assertEqual(2, response_json.call_count)
        self.assertEqual(2, response_items.call_count)
        self.assertFalse(cache_path.exists())


if __name__ == "__main__":
    unittest.main()
