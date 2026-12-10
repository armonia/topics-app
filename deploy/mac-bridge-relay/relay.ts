/**
 * THE MAC BRIDGE RELAY (option B), meant for the Hetzner node. It meets two
 * clients and trusts neither with anything it can check itself:
 *  - the MAC, which connects OUT to `/mac` (WebSocket) with the relay secret:
 *    the Mac opens no port, and a second Mac connection replaces the first;
 *  - a CLOUD SESSION, which speaks MCP (streamable HTTP, JSON answers) on
 *    `POST /mcp` with its per-card key as a Bearer token.
 * The relay does not judge keys or paths: it forwards each tool call to the
 * Mac, which verifies the key, the card, the allowlist and the limits
 * (`server/services/mac-bridge-relay.ts`). What the relay enforces is its own
 * shape: a body cap, a per-key rate, a timeout, and the GENERAL SWITCH: while
 * the kill file exists (or `MAC_BRIDGE_RELAY_OFF=1`) every request gets 503 and
 * the Mac's socket is closed.
 *
 * Run: `MAC_BRIDGE_RELAY_SECRET=... bun deploy/mac-bridge-relay/relay.ts`
 * (behind the node's TLS proxy). Not to be started before the verifier pass
 * and the owner's yes (06/12/2026).
 */
import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import type { ServerWebSocket } from "bun";

const MAX_BODY = 64 * 1024;
const CALL_TIMEOUT_MS = 20_000;
const RATE_PER_MINUTE = 60;
/** Asks in flight at once, all keys together: random keys must not flood the Mac. */
const MAX_PENDING = 50;
const MAX_TRACKED_KEYS = 5_000;
/** Refused keys from one address inside a minute before that address is locked out. */
const MAX_REFUSALS_PER_MINUTE = 10;
const LOCKOUT_MS = 5 * 60_000;

const TOOL = {
  name: "read_file",
  description: "Read one file of the Mac, read only, within the card's allowlist. Paths like ~/bin/x or an absolute path.",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createRelayServer(opts: {
  macSecret: string;
  port?: number;
  hostname?: string;
  killFile?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
}) {
  if (!opts.macSecret || opts.macSecret.length < 32) throw new Error("MAC_BRIDGE_RELAY_SECRET must be at least 32 characters");
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  let mac: ServerWebSocket<unknown> | null = null;
  const pending = new Map<string, (a: { status: number; body: string }) => void>();
  const hits = new Map<string, number[]>();
  /** Refusals per address, and the addresses locked out until a time. */
  const refusals = new Map<string, number[]>();
  const lockedUntil = new Map<string, number>();
  function noteRefusal(addr: string): void {
    const t = now();
    const recent = (refusals.get(addr) ?? []).filter((x) => t - x < 60_000);
    recent.push(t);
    refusals.set(addr, recent);
    if (recent.length >= MAX_REFUSALS_PER_MINUTE) { lockedUntil.set(addr, t + LOCKOUT_MS); refusals.delete(addr); }
    if (refusals.size > MAX_TRACKED_KEYS) refusals.clear();
    if (lockedUntil.size > MAX_TRACKED_KEYS) lockedUntil.clear();
  }
  const off = () => env.MAC_BRIDGE_RELAY_OFF === "1" || (!!opts.killFile && existsSync(opts.killFile));

  const rpc = (id: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
  const rpcError = (id: unknown, code: number, message: string, status = 200) =>
    Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });

  function rateOk(key: string): boolean {
    const t = now();
    if (hits.size > MAX_TRACKED_KEYS) {
      for (const [k, v] of hits) if (v.every((x) => t - x >= 60_000)) hits.delete(k);
      if (hits.size > MAX_TRACKED_KEYS) return false;
    }
    const recent = (hits.get(key) ?? []).filter((x) => t - x < 60_000);
    recent.push(t);
    hits.set(key, recent);
    return recent.length <= RATE_PER_MINUTE;
  }

  function askMac(key: string, tool: string, args: unknown): Promise<{ status: number; body: string }> {
    if (!mac) return Promise.resolve({ status: 503, body: "the Mac is not connected" });
    if (pending.size >= MAX_PENDING) return Promise.resolve({ status: 429, body: "too many asks in flight" });
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(id); resolve({ status: 504, body: "the Mac did not answer" }); }, CALL_TIMEOUT_MS);
      pending.set(id, (a) => { clearTimeout(timer); resolve(a); });
      mac!.send(JSON.stringify({ id, key, tool, args: args ?? {} }));
    });
  }

  const server = Bun.serve({
    port: opts.port ?? 0,
    hostname: opts.hostname ?? "127.0.0.1",
    // The cap holds for chunked bodies too, which carry no content-length.
    maxRequestBodySize: MAX_BODY,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (off()) {
        try { mac?.close(1013, "relay off"); } catch { /* already closed */ }
        mac = null;
        return new Response("relay off", { status: 503 });
      }
      const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (url.pathname === "/mac") {
        if (!sameSecret(bearer, opts.macSecret)) return new Response("unauthorized", { status: 401 });
        return srv.upgrade(req) ? undefined : new Response("upgrade required", { status: 426 });
      }
      if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
      if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
      const addr = srv.requestIP(req)?.address ?? "unknown";
      if ((lockedUntil.get(addr) ?? 0) > now()) return new Response("locked out", { status: 429 });
      if (!bearer) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
      if (!rateOk(bearer)) return new Response("too many requests", { status: 429 });
      const len = Number(req.headers.get("content-length") ?? "0");
      if (len > MAX_BODY) return new Response("body too large", { status: 413 });
      const raw = await req.text();
      if (raw.length > MAX_BODY) return new Response("body too large", { status: 413 });
      let msg: { id?: unknown; method?: string; params?: { name?: string; arguments?: unknown } };
      try { msg = JSON.parse(raw); } catch { return rpcError(null, -32700, "parse error", 400); }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return rpcError(null, -32600, "invalid request", 400);
      switch (msg.method) {
        case "initialize":
          return rpc(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mac-bridge", version: "1" } });
        case "notifications/initialized":
          return new Response(null, { status: 202 });
        case "tools/list":
          return rpc(msg.id, { tools: [TOOL] });
        case "tools/call": {
          const a = await askMac(bearer, msg.params?.name ?? "", msg.params?.arguments);
          // A refused key is an HTTP 401, so a client that retries on auth errors stops here.
          if (a.status === 401) { noteRefusal(addr); return rpcError(msg.id, -32001, a.body, 401); }
          return rpc(msg.id, { content: [{ type: "text", text: a.status === 200 ? a.body : `refused (${a.status}): ${a.body}` }], isError: a.status !== 200 });
        }
        default:
          return rpcError(msg.id, -32601, "method not found");
      }
    },
    websocket: {
      open(ws) {
        try { mac?.close(1012, "replaced"); } catch { /* already closed */ }
        mac = ws;
      },
      message(_ws, data) {
        let a: { id?: string; status?: number; body?: string };
        try { a = JSON.parse(String(data)); } catch { return; }
        const done = a.id ? pending.get(a.id) : undefined;
        if (!done) return;
        pending.delete(a.id!);
        done({ status: Number(a.status) || 500, body: String(a.body ?? "") });
      },
      close(ws) { if (mac === ws) mac = null; },
    },
  });
  return { server, url: `http://${server.hostname}:${server.port}`, macConnected: () => mac !== null, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const r = createRelayServer({
    macSecret: process.env.MAC_BRIDGE_RELAY_SECRET ?? "",
    port: Number(process.env.PORT ?? 8787),
    killFile: process.env.MAC_BRIDGE_RELAY_KILL_FILE ?? "/etc/mac-bridge-relay/off",
  });
  console.info(`mac-bridge relay on ${r.url}`);
}
