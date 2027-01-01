"""Model gateway of a round, and the counter of what the round spends.

  container -> box relay -> sock/box/model.sock -> THIS -> sock/hub/hub.sock -> ssh -R -> model hub of the Mac

Every call of every arm passes here, cut ones and the server's own included, so the
ledger holds the round's spend and nobody else's. One "open" line when a call leaves,
one "close" line when it ends: a call without its close is counted at its estimate.
Points are fixed when the call ends, so the total never goes down.
"""
import asyncio
import json
import os
import time
import uuid

from aiohttp import ClientConnectorError, ClientSession, ClientTimeout, ServerDisconnectedError, UnixConnector, web

from pricing import BASE, LEDGER, points, read_ledger, usd

ROUND = os.environ["ROUND_NAME"]
HARD_MAX = float(os.environ.get("TOTAL_POINTS_MAX", "10"))
PATHS = {"/v1/messages", "/v1/messages/count_tokens"}
DROP = {"host", "authorization", "x-api-key", "cookie", "content-length", "accept-encoding", "connection",
        "anthropic-beta", "x-topics-cwd", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade",
        "proxy-authorization", "proxy-connection"}
DROP_BACK = {"content-length", "content-encoding", "connection", "keep-alive", "transfer-encoding", "set-cookie",
             "accept-encoding"}
OUTAGE_SEC = 300  # how long a call waits for the tunnel to come back, before any byte of answer


def write(line):
    with open(LEDGER, "a") as f:
        f.write(json.dumps(line) + "\n")


class Usage:
    """Token counts of one answer, streamed or not."""

    def __init__(self):
        self.t, self.buf, self.chars, self.stopped, self.seen = {}, b"", 0, False, False

    def take(self, u):
        self.seen = True
        split = u.get("cache_creation") or {}
        got = {"input": u.get("input_tokens"), "cache_read": u.get("cache_read_input_tokens"),
               "cache_write": u.get("cache_creation_input_tokens"),
               "cache_write_1h": split.get("ephemeral_1h_input_tokens"), "output": u.get("output_tokens")}
        for k, v in got.items():
            if isinstance(v, (int, float)):
                self.t[k] = max(self.t.get(k, 0), v)

    def feed(self, chunk):
        self.buf += chunk
        while b"\n" in self.buf:
            line, self.buf = self.buf.split(b"\n", 1)
            if not line.startswith(b"data:"):
                continue
            try:
                d = json.loads(line[5:])
            except ValueError:
                continue
            kind = d.get("type")
            if kind == "message_start":
                self.take(d["message"].get("usage") or {})
            elif kind == "message_delta":
                self.take(d.get("usage") or {})
                self.stopped = True
            elif kind == "content_block_delta":
                self.chars += sum(len(v) for v in d["delta"].values() if isinstance(v, str))

    def bill(self, status, note, guess):
        """(tokens, whether they are an estimate) of a call that ended with this HTTP status, 0 when none came."""
        if status not in (0, 200) or (note or "").startswith("tunnel"):
            return {}, False  # refused, or never left: nothing was generated
        if not self.seen:
            return guess, True
        if not self.stopped:
            return {**self.t, "output": max(self.t.get("output", 0), self.chars // 2) + 1000}, True
        return dict(self.t), False


def refuse(status, kind, message):
    return web.json_response({"type": "error", "error": {"type": kind, "message": message}}, status=status)


async def handle(req):
    if req.path not in PATHS or req.method != "POST":
        return refuse(404, "not_found_error", "not found")
    given = req.headers.get("authorization", "").removeprefix("Bearer ").strip() or req.headers.get("x-api-key", "")
    if given != req.app["token"]:
        return refuse(401, "authentication_error", "bench token")
    body = await req.read()
    free = req.path.endswith("count_tokens")
    if not free and req.app["spent"][0] >= HARD_MAX:
        return refuse(403, "permission_error", "bench points used up")
    try:
        model = str(json.loads(body).get("model"))
    except (ValueError, AttributeError):
        model = "unknown"
    beta = [b.strip() for b in req.headers.get("anthropic-beta", "").split(",") if b.strip()]
    if "oauth-2025-04-20" not in beta:
        beta.append("oauth-2025-04-20")
    # x-topics-cwd: the hub keeps its own list of calls by folder, which is how this count is checked against it.
    headers = {k: v for k, v in req.headers.items() if k.lower() not in DROP} | {
        "anthropic-beta": ",".join(beta), "authorization": "Bearer terminal-bench", "accept-encoding": "identity",
        "x-topics-cwd": f"/terminal-bench/{ROUND}"}
    guess = {"cache_write": len(body) // 3, "output": 16000}
    row = {"call": uuid.uuid4().hex[:12], "round": ROUND, "model": model, "agent": req.headers.get("user-agent", "")[:60]}
    if not free:
        write({"ev": "open", "ts": time.time(), **row, "points": points(model, guess)})
    use, status, note = Usage(), 0, None
    try:
        t0 = time.monotonic()
        while True:
            try:
                up = await req.app["http"].post(f"http://hub{req.path_qs}", data=body, headers=headers)
                break
            except (ClientConnectorError, ServerDisconnectedError) as e:
                if time.monotonic() - t0 > OUTAGE_SEC:
                    note = f"tunnel: {type(e).__name__}"
                    return refuse(503, "api_error", "model tunnel down")
                await asyncio.sleep(3)
        async with up:
            status = up.status
            resp = web.StreamResponse(status=status,
                                      headers={k: v for k, v in up.headers.items() if k.lower() not in DROP_BACK})
            await resp.prepare(req)
            sse, whole = "event-stream" in up.headers.get("content-type", ""), b""
            async for chunk in up.content.iter_any():
                if sse:
                    use.feed(chunk)
                else:
                    whole += chunk
                await resp.write(chunk)
            if not sse and status == 200 and not free:
                try:
                    use.take(json.loads(whole)["usage"])
                    use.stopped = True
                except (ValueError, KeyError, TypeError):
                    pass  # billed at the estimate below
            await resp.write_eof()
        return resp
    except BaseException as e:
        note = note or type(e).__name__
        raise
    finally:
        if not free:
            t, estimated = use.bill(status, note, guess)
            line = {"ev": "close", "ts": time.time(), **row, "status": status, **t, "estimated": estimated, "note": note,
                    "usd": round(usd(model, t), 6), "points": round(points(model, t), 6)}
            write(line)
            req.app["spent"][0] += line["points"]


async def main():
    sock = f"{BASE}/sock/box/model.sock"
    if os.path.exists(sock):
        os.unlink(sock)
    app = web.Application(client_max_size=64 * 2**20)
    with open(f"{BASE}/token") as f:
        app["token"] = f.read().strip()
    app["spent"] = [read_ledger()["points"]]
    app["http"] = ClientSession(connector=UnixConnector(f"{BASE}/sock/hub/hub.sock", limit=0),
                                timeout=ClientTimeout(total=None, sock_connect=10, sock_read=1800))
    app.router.add_route("*", "/{tail:.*}", handle)
    runner = web.AppRunner(app, access_log=None, handler_cancellation=True)
    await runner.setup()
    await web.UnixSite(runner, sock).start()
    os.chmod(sock, 0o600)
    print(f"meter up, {app['spent'][0]:.4f} points so far, ceiling {HARD_MAX:g}", flush=True)
    await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main())
