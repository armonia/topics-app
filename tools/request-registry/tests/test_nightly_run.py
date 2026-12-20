"""Nightly run: Claude Code every day, incremental registry without duplicates, connection errors named correctly."""
import collections
import contextlib
import datetime as dt
import http.server
import io
import json
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import registry


def stamp(minutes_ago=60):
    return (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=minutes_ago)).isoformat().replace("+00:00", "Z")


def row(uuid, content, minutes_ago=60, **fields):
    return dict({"type": "user", "uuid": uuid, "timestamp": stamp(minutes_ago), "entrypoint": "cli",
                 "turnOrigin": "human", "origin": {"kind": "human"},
                 "message": {"role": "user", "content": content}}, **fields)


class ClaudeCodeEveryDayTest(unittest.TestCase):
    def collect(self, rows):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "-Users-x-Projects-zeno"
            project.mkdir()
            (project / "s1abcdef.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
            saved = registry.PROJECTS
            registry.PROJECTS = Path(tmp)
            try:
                now = dt.datetime.now(dt.timezone.utc)
                found = registry.collect_person_claude(now - dt.timedelta(hours=24), now)
            finally:
                registry.PROJECTS = saved
        return {m["msg_id"]: m for m in found}

    def test_what_owner_typed_comes_in_whole_with_the_project(self):
        long_text = "rifai la landing. " + "dettaglio importante, " * 150 + "FINE-DELLA-RICHIESTA"
        got = self.collect([row("u1", long_text)])
        self.assertIn("u1", got)
        self.assertTrue(got["u1"]["text"].endswith("FINE-DELLA-RICHIESTA"))
        self.assertGreater(len(got["u1"]["text"]), 3000)
        self.assertIn("zeno", got["u1"]["project"])

    def test_tool_results_system_reminders_and_subagents_stay_out(self):
        got = self.collect([
            row("tool", [{"type": "tool_result", "tool_use_id": "t1", "content": "output di un comando"}]),
            row("rem", "<system-reminder>solo un promemoria dell'app</system-reminder>"),
            row("side", "richiesta di un sottoagente", isSidechain=True),
            row("ok", "metti il logo nuovo nel footer"),
        ])
        self.assertEqual(sorted(got), ["ok"])

    def test_sessions_born_from_cron_or_agents_stay_out(self):
        got = self.collect([
            row("cron", "Giro notturno: controlla le card ferme", turnOrigin="scheduled", origin={"kind": "task-notification"}),
            row("sdk", "fai il lavoro che ti ho descritto nel brief", entrypoint="sdk-cli", turnOrigin="sdk", origin={"kind": "sdk"}),
            row("brief", "# Brief per l'agente\n\nrepo: topics-app\nfai X"),
            row("ok", "controlla perché la tray non si aggiorna"),
        ])
        self.assertEqual(sorted(got), ["ok"])

    def test_outside_the_24_hours_stays_out(self):
        got = self.collect([row("vecchio", "richiesta di due giorni fa", minutes_ago=60 * 48), row("ok", "richiesta di un'ora fa")])
        self.assertEqual(sorted(got), ["ok"])


class RegistryTwiceTest(unittest.TestCase):
    """The run happens twice (or the message file overlaps the previous night): the registry never takes the same request twice."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved = (registry.REGISTRY, registry.CACHE, registry.extract_items, registry.load_cards, registry.create_card)
        registry.REGISTRY = self.root / "registry.jsonl"
        registry.CACHE = self.root / "llm.jsonl"
        registry.extract_items = lambda messages, stats: [[{"author": "owner", "type": "request", "text": m["text"]}] for m in messages]
        self.board_calls = []
        registry.load_cards = lambda: self.board_calls.append("load_cards") or []
        registry.create_card = lambda voice: self.board_calls.append("create_card") or "x"
        self.items = [
            {"ts": stamp(90), "label": "dm", "text": "fammi il report dei costi ogni lunedì"},
            {"ts": stamp(80), "label": "claude-code:Projects-zeno/s1abcdef", "text": "controlla perché la tray non si aggiorna"},
            {"ts": stamp(70), "label": "dm", "text": "[Request interrupted by user]"},
        ]

    def tearDown(self):
        registry.REGISTRY, registry.CACHE, registry.extract_items, registry.load_cards, registry.create_card = self.saved
        self.tmp.cleanup()

    def ingest(self, items=None):
        path = self.root / "messaggi.json"
        path.write_text(json.dumps(self.items if items is None else items), encoding="utf-8")
        import argparse, io, contextlib
        with contextlib.redirect_stdout(io.StringIO()) as out:
            code = registry.ingest(argparse.Namespace(file=str(path)))
        self.assertEqual(code, 0)
        return out.getvalue()

    def rows(self):
        return [json.loads(l) for l in registry.REGISTRY.read_text().splitlines() if l.strip()] if registry.REGISTRY.exists() else []

    def test_first_night_adds_the_requests_and_never_touches_the_board(self):
        self.assertIn("2 new rows", self.ingest())
        rows = self.rows()
        self.assertEqual(len(rows), 2)  # the interruption marker is prefiltered
        self.assertEqual({r["author"] for r in rows}, {"user"})
        self.assertEqual({r["source"] for r in rows}, {"topics", "claude"})
        self.assertEqual(self.board_calls, [])

    def test_second_run_adds_nothing(self):
        self.ingest()
        self.assertIn("0 new rows", self.ingest())
        self.assertEqual(len(self.rows()), 2)

    def test_a_run_stopped_midway_keeps_the_slices_already_written(self):
        registry.INGEST_SLICE = 2
        many = [{"ts": stamp(300 - n), "label": "dm", "text": f"richiesta numero {n} sul tema {n * 7}"} for n in range(6)]
        calls = []
        real = registry.extract_items

        def stop_on_third_slice(messages, stats):
            calls.append(len(messages))
            if len(calls) == 3:
                raise registry.ExtractionFailure("tempo scaduto")
            return real(messages, stats)

        registry.extract_items = stop_on_third_slice
        try:
            with self.assertRaises(registry.ExtractionFailure):
                self.ingest(many)
        finally:
            registry.INGEST_SLICE = 20
        self.assertEqual(len(self.rows()), 4)  # le prime due fette sono nel registry
        registry.extract_items = real
        self.ingest(many)
        self.assertEqual(len(self.rows()), 6)  # la notte dopo si completa, senza doppioni

    def test_overlapping_night_adds_only_the_new_message(self):
        self.ingest()
        nuovo = {"ts": stamp(10), "label": "dm", "text": "manda il riepilogo delle fatture ogni venerdì"}
        self.assertIn("1 new rows", self.ingest(self.items + [nuovo]))
        self.assertEqual(len(self.rows()), 3)
        self.assertEqual(len({r["id"] for r in self.rows()}), 3)


class ProviderBreakerTest(unittest.TestCase):
    """With the first provider returning 503 each batch cost 2 minutes: a provider that ran out of retries is not tried again on later batches."""

    def test_a_dead_provider_is_tried_once_per_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            saved = (registry.CACHE, registry.call_provider)
            registry.CACHE = Path(tmp) / "llm.jsonl"
            calls = []

            def fake(provider, batch, usage):
                calls.append(provider[0])
                if provider[0] == "gemini":
                    raise RuntimeError("gemini: HTTP 503")
                return {"items": [{"i": index, "author": "owner", "type": "request", "text": "richiesta " + str(index)} for index in range(len(batch))]}, "m"

            registry.call_provider = fake
            try:
                messages = [registry.make_message("topics", "dm", "dm", f"m{n}", stamp(100 - n), f"richiesta numero {n} diversa dalle altre") for n in range(40)]
                registry.extract_items(messages, registry.new_stats())
            finally:
                registry.CACHE, registry.call_provider = saved
        batches = len(registry.make_batches(messages))
        self.assertGreaterEqual(batches, 8)
        self.assertEqual(calls.count("gemini"), 1)  # once, not once per batch
        self.assertEqual(calls.count("groq"), batches)


    def test_a_timeout_on_the_first_batch_does_not_retire_the_provider(self):
        with tempfile.TemporaryDirectory() as tmp:
            saved = (registry.CACHE, registry.call_provider)
            registry.CACHE = Path(tmp) / "llm.jsonl"
            calls = []
            timeout_text = "gemini: " + registry.connection_failure(TimeoutError("timed out"))

            def fake(provider, batch, usage):
                calls.append(provider[0])
                if provider[0] == "gemini" and calls.count("gemini") == 1:
                    raise RuntimeError(timeout_text)
                return {"items": [{"i": index, "author": "owner", "type": "request", "text": "richiesta " + str(index)} for index in range(len(batch))]}, "m"

            registry.call_provider = fake
            try:
                messages = [registry.make_message("topics", "dm", "dm", f"m{n}", stamp(100 - n), f"richiesta numero {n} diversa dalle altre") for n in range(40)]
                registry.extract_items(messages, registry.new_stats())
            finally:
                registry.CACHE, registry.call_provider = saved
        self.assertNotIn("HTTP", timeout_text)
        self.assertGreaterEqual(len(registry.make_batches(messages)), 8)
        self.assertGreater(calls.count("gemini"), 1)  # the second batch tries gemini again
        self.assertEqual(calls.count("groq"), 1)  # only the batch that timed out fell back

class KeychainLookupTest(unittest.TestCase):
    def ingest(self, keychain_results):
        response = {
            "choices": [{"message": {"content": json.dumps({"items": [
                {"i": 0, "author": "user", "type": "request", "text": "Check the backup every morning"},
            ]})}}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            messages = root / "messages.json"
            messages.write_text(json.dumps([
                {"ts": stamp(), "label": "dm", "text": "Please check the backup every morning"},
            ]), encoding="utf-8")
            output = root / "registry.jsonl"
            stderr = io.StringIO()
            with patch.object(registry, "PROVIDER_ORDER", ("gemini",)), patch.object(
                registry, "REGISTRY", output
            ), patch.object(registry, "CACHE", root / "cache.jsonl"), patch.object(
                registry.subprocess, "run", side_effect=keychain_results
            ) as lookup, patch.object(
                registry.urllib.request, "urlopen", return_value=io.BytesIO(json.dumps(response).encode())
            ) as provider, contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
                status = registry.main(["ingest", "--file", str(messages)])
            rows = output.read_text(encoding="utf-8").splitlines() if output.exists() else []
            return status, rows, stderr.getvalue(), lookup.call_count, provider.call_count

    def test_ingest_retries_a_keychain_timeout(self):
        # @covers REQUEST-REGISTRY-01
        timeout = subprocess.TimeoutExpired("security", 8)
        success = subprocess.CompletedProcess("security", 0, stdout="test-key\n")
        status, rows, error, lookups, calls = self.ingest([timeout, success])
        self.assertEqual(status, 0, error)
        self.assertEqual(len(rows), 1)
        self.assertEqual((lookups, calls), (2, 1))

    def test_ingest_names_keychain_unavailability(self):
        # @covers REQUEST-REGISTRY-01
        timeout = subprocess.TimeoutExpired("security", 8)
        unavailable = subprocess.CompletedProcess("security", 36)
        for results, reason in (([timeout, timeout], "Keychain lookup timed out"),
                                ([unavailable], "Keychain lookup failed (exit 36)")):
            with self.subTest(reason=reason):
                status, rows, error, lookups, calls = self.ingest(results)
                self.assertEqual(status, 4)
                self.assertIn("gemini: " + reason, error)
                self.assertEqual((rows, lookups, calls), ([], len(results), 0))


class ConnectionFailureNameTest(unittest.TestCase):
    """A slow provider (read timeout) or a closed connection was reported as a missing network:
    the failure name must say the real cause."""

    def setUp(self):
        self.saved = (registry.RETRY_LIMIT, registry.PROVIDER_TIMEOUT_S, registry.keychain_secret)
        registry.RETRY_LIMIT, registry.PROVIDER_TIMEOUT_S = 1, 1
        registry.keychain_secret = lambda service: "chiave"

    def tearDown(self):
        registry.RETRY_LIMIT, registry.PROVIDER_TIMEOUT_S, registry.keychain_secret = self.saved

    def call(self, url):
        message = registry.make_message("claude", "claude", "abcd1234", "m1", stamp(), "fammi il report ogni mattina")
        batch = registry.make_batches([message])[0]
        usage = collections.defaultdict(collections.Counter)
        with self.assertRaises(RuntimeError) as caught:
            registry.call_provider(("gemini", "m", url, "gemini"), batch, usage)
        return str(caught.exception)

    def serve(self, handler):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}/v1"

    def test_slow_provider_is_a_timeout_not_a_missing_network(self):
        class Slow(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                time.sleep(2.5)
            def log_message(self, *a): pass
        message = self.call(self.serve(Slow))
        self.assertIn("timeout", message)
        self.assertNotIn("network unavailable", message)

    def test_connection_closed_by_the_provider_is_not_a_missing_network(self):
        class Hangup(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.connection.close()
            def log_message(self, *a): pass
        message = self.call(self.serve(Hangup))
        self.assertIn("connection closed by the provider", message)
        self.assertNotIn("network unavailable", message)

    def test_a_missing_network_is_still_called_that(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        self.assertIn("network unavailable", self.call(f"http://127.0.0.1:{port}/v1"))


if __name__ == "__main__":
    unittest.main()
