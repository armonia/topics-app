"""The node side of a round: what the counter bills, and when the brake closes."""
import asyncio
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import ThreadingUnixStreamServer

NODE = Path(__file__).resolve().parent / "node"
MODEL = "claude-sonnet-5-5"
START = {"type": "message_start", "message": {"usage": {"input_tokens": 100, "cache_read_input_tokens": 10_000,
         "cache_creation_input_tokens": 1000, "output_tokens": 1}}}
TEXT = {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "x" * 4000}}
END = {"type": "message_delta", "usage": {"output_tokens": 500}}
# 100 x 2 + 1000 x 2.5 + 10000 x 0.1 + 500 x 10, per million
WHOLE_USD = 0.0087


class Hub(BaseHTTPRequestHandler):
    """A model that answers what the call asks for: whole, cut before its end, or refused."""
    def log_message(self, *args): pass
    def address_string(self): return "hub"

    def do_GET(self):
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        want = json.loads(self.rfile.read(int(self.headers["content-length"])))["want"]
        if want == "refused":
            self.send_response(529)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        for event in [START, TEXT] + ([END] if want == "whole" else []):
            self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())


class NodeCase(unittest.TestCase):
    def setUp(self):
        # Short: the path of a unix socket has a limit of about 100 characters.
        self.tmp = tempfile.TemporaryDirectory(dir="/tmp", prefix="tb")
        self.addCleanup(self.tmp.cleanup)
        self.base = self.tmp.name
        for d in ("box", "hub"):
            os.makedirs(f"{self.base}/sock/{d}")
        Path(self.base, "token").write_text("t0k")
        self.accounts()
        self.hub = ThreadingUnixStreamServer(f"{self.base}/sock/hub/hub.sock", Hub)
        self.hub.daemon_threads = True
        threading.Thread(target=self.hub.serve_forever, daemon=True).start()
        self.addCleanup(self.hub.server_close)
        self.addCleanup(self.hub.shutdown)
        self.env = {**os.environ, "TBENCH_BASE": self.base, "ROUND_NAME": "r"}

    def accounts(self, week=0.5, five=0.1, available=True, read=0, pushed=0, rate=0.0266):
        now = time.time()
        Path(self.base, "accounts.json").write_text(json.dumps({"pushedAt": now - pushed, "pointsPerUsd": rate, "accounts": [
            {"available": available, "utilization7d": week, "utilization5h": five, "updatedAt": (now - read) * 1000}]}))

    def quota(self):
        r = subprocess.run([sys.executable, NODE / "quota-command.py"], env=self.env, capture_output=True, text=True)
        return (json.loads(r.stdout) if r.returncode == 0 else None), r.stderr

    def ledger(self, *lines):
        Path(self.base, "ledger.jsonl").write_text("".join(json.dumps(line) + "\n" for line in lines))


class Brake(NodeCase):
    def test_a_plan_with_room_lets_through_and_reports_only_the_rounds_own_points(self):
        self.ledger({"ev": "close", "call": "a", "round": "r", "status": 200, "estimated": False, "points": 0.25},
                    {"ev": "open", "call": "b", "round": "r", "points": 0.5})
        self.assertEqual(self.quota()[0], {"fiveHour": 10.0, "weekly": 0.75})

    def test_no_room_no_reading_or_no_tunnel_closes(self):
        for case in ({"week": 0.9}, {"five": 0.8}, {"available": False}, {"read": 2000}, {"pushed": 400}, {"week": None}):
            self.accounts(**case)
            self.assertIsNone(self.quota()[0], case)
        self.accounts()
        self.ledger({"ev": "close", "call": "a", "round": "r", "status": 200, "estimated": False, "points": 10})
        self.assertIsNone(self.quota()[0])
        self.assertTrue(json.loads(Path(self.base, "last-check.json").read_text())["final"])
        Path(self.base, "ledger.jsonl").write_text("{half a line")
        self.assertIsNone(self.quota()[0])
        os.unlink(f"{self.base}/ledger.jsonl")
        self.assertIsNotNone(self.quota()[0])
        os.unlink(f"{self.base}/sock/hub/hub.sock")
        self.assertIsNone(self.quota()[0])
        os.unlink(f"{self.base}/accounts.json")
        self.assertIsNone(self.quota()[0])


try:
    import aiohttp
except ImportError:  # Harbor brings it; the rules above need nothing
    aiohttp = None


@unittest.skipUnless(aiohttp, "aiohttp comes with Harbor")
class Meter(NodeCase):
    def calls(self, *wants, token="t0k", env=None):
        meter = subprocess.Popen([sys.executable, NODE / "meter.py"], env={**self.env, **(env or {})}, stdout=subprocess.PIPE, text=True)
        self.addCleanup(meter.stdout.close)
        self.addCleanup(meter.wait)
        self.addCleanup(meter.kill)
        self.assertIn("meter up", meter.stdout.readline())

        async def run():
            out = []
            async with aiohttp.ClientSession(connector=aiohttp.UnixConnector(f"{self.base}/sock/box/model.sock")) as http:
                for want in wants:
                    async with http.post("http://m/v1/messages", json={"model": MODEL, "want": want},
                                         headers={"authorization": f"Bearer {token}"}) as r:
                        await r.read()
                        out.append(r.status)
            return out
        statuses = asyncio.run(run())
        path = Path(self.base, "ledger.jsonl")
        rows = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
        return statuses, [r for r in rows if r["ev"] == "close"]

    def test_a_whole_call_is_billed_exactly_a_cut_one_above_what_was_seen_a_refused_one_nothing(self):
        statuses, (whole, cut, refused) = self.calls("whole", "cut", "refused")
        self.assertEqual(statuses, [200, 200, 529])
        self.assertEqual((whole["usd"], whole["estimated"]), (WHOLE_USD, False))
        self.assertAlmostEqual(whole["points"], WHOLE_USD * 0.0266 * 1.5, places=6)
        self.assertTrue(cut["estimated"])
        self.assertGreaterEqual(cut["output"], 3000)  # half its characters, plus a thousand
        self.assertEqual((refused["usd"], refused["status"]), (0, 529))

    def test_a_wrong_token_and_a_spent_ceiling_never_reach_the_model(self):
        self.assertEqual(self.calls("whole", token="no"), ([401], []))
        self.assertEqual(self.calls("whole", env={"TOTAL_POINTS_MAX": "0"}), ([403], []))


if __name__ == "__main__":
    unittest.main()
