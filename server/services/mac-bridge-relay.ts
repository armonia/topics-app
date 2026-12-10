/**
 * MAC BRIDGE, LIVE READS (option B): a cloud session reads an allowlisted file
 * of this Mac WHILE it runs, through a relay on the Hetzner node. The Mac opens
 * the connection itself (outbound WebSocket): no port is opened on the Mac.
 *
 * OFF by default, behind three switches that must all be on:
 *  - `TOPICS_MAC_BRIDGE=1`        the bridge itself (`mac-bridge.ts`);
 *  - `TOPICS_MAC_BRIDGE_RELAY=1`  this live channel;
 *  - `TOPICS_MAC_BRIDGE_RELAY_URL` and `_SECRET`  where the relay is, and the
 *    secret that tells the relay this is the Mac.
 * `stop()` is the general switch: it closes the channel and refuses everything.
 * Not to be switched on before a verifier agent other than its author tried to
 * break it and failed, and the owner said yes (decision of 06/12/2026).
 *
 * What a cloud session can do: `read_file` on the bridge's allowlist (denylist
 * wins, symlinks resolved, `..` refused), with a key bound to ONE card that
 * expires with the session or after 2 hours at most, and dies the moment the
 * card leaves in_progress (`cardInProgress`). Per card: a cap on bytes and on
 * requests. Every read, and every refusal, is one line in the card's thread.
 * The relay checks nothing of this: the Mac decides, so a compromised relay can
 * ask only what a valid key could.
 */
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import {
  cardOfToken,
  checkBridgePath,
  issueCardToken,
  verifyCardToken,
  type AuditLine,
  type BridgeConfig,
} from "./mac-bridge";

/** A key lives at most this long, whatever the session does. */
export const RELAY_KEY_TTL_MS = 2 * 3_600_000;

/** Relay keys are signed with a derived secret and the 2 hour cap, so a launch token (12 hours, main secret) is no key. */
function relayCfg(cfg: BridgeConfig, runNonce = ""): BridgeConfig {
  const secret = createHmac("sha256", cfg.secret).update(`mac-bridge-relay-key:${runNonce}`).digest();
  return { ...cfg, secret, tokenTtlMs: RELAY_KEY_TTL_MS };
}
/** Bytes a card may read through the relay, all reads together. */
export const RELAY_MAX_BYTES_PER_CARD = 8 * 1024 * 1024;
/** Reads a card may make through the relay. */
export const RELAY_MAX_REQUESTS_PER_CARD = 200;

/** One question the relay forwards from a cloud session. */
export interface RelayAsk { id: string; key: string; tool: string; args: Record<string, unknown> }
/** The Mac's answer, back through the relay. */
export interface RelayAnswer { id: string; status: 200 | 400 | 401 | 403 | 404 | 413 | 429 | 503; body: string }

export function relaySwitches(env: Record<string, string | undefined> = process.env): { on: boolean; url: string | null; secret: string | null } {
  const url = env.TOPICS_MAC_BRIDGE_RELAY_URL?.trim() || null;
  const secret = env.TOPICS_MAC_BRIDGE_RELAY_SECRET?.trim() || null;
  const on = env.TOPICS_MAC_BRIDGE === "1" && env.TOPICS_MAC_BRIDGE_RELAY === "1" && !!url && !!secret;
  return { on, url, secret };
}

/**
 * The reader: answers one ask, with every rule of the bridge. Pure apart from
 * the file system, so the tests drive it with or without a relay in between.
 */
export function createRelayReader(deps: {
  cfg: BridgeConfig;
  /** The card's live run: false once the card left in_progress or its session ended. */
  cardInProgress: (cardId: string) => boolean;
  /** The card's repo, added to the allowlist for that card only. */
  rootsOf?: (cardId: string) => readonly string[];
  audit: (a: AuditLine) => void;
  now?: () => number;
  maxBytesPerCard?: number;
  maxRequestsPerCard?: number;
}) {
  const now = deps.now ?? Date.now;
  const maxBytes = deps.maxBytesPerCard ?? RELAY_MAX_BYTES_PER_CARD;
  const maxReqs = deps.maxRequestsPerCard ?? RELAY_MAX_REQUESTS_PER_CARD;
  const used = new Map<string, { bytes: number; reqs: number }>();
  let killed = false;
  /** The nonce of each card's current run: it is part of the signing secret, so a key of an earlier run of the same card signs nothing. */
  const runNonce = new Map<string, string>();

  return {
    /** A key for one card's session: expires at the session's end or after 2 hours, whichever first. */
    issueKey(cardId: string, sessionEndsAt?: number): string {
      const cap = now() + RELAY_KEY_TTL_MS;
      const nonce = randomBytes(16).toString("hex");
      runNonce.set(cardId, nonce);
      return issueCardToken(relayCfg(deps.cfg, nonce), cardId, now(), Math.min(cap, sessionEndsAt ?? cap));
    },
    /** The card's run is over: its key is dead even before it expires. */
    endRun(cardId: string): void { runNonce.delete(cardId); },
    /** The general switch: from now on every ask is refused. */
    kill(): void { killed = true; },
    answer(ask: RelayAsk): RelayAnswer {
      const reply = (status: RelayAnswer["status"], body: string): RelayAnswer => ({ id: ask.id, status, body });
      if (killed || !deps.cfg.enabled) return reply(503, "bridge off");
      const cardId = cardOfToken(ask.key);
      if (!cardId) return reply(401, "malformed key");
      const nonce = runNonce.get(cardId);
      if (nonce === undefined) return reply(401, "no run for this key");
      const auth = verifyCardToken(relayCfg(deps.cfg, nonce), ask.key, cardId, now(), deps.cardInProgress);
      if (auth.status === 401) {
        // A refusal for a bad signature names a card nobody proved: it writes to no thread.
        if (auth.reason === "malformed token" || auth.reason === "bad signature") return reply(401, auth.reason);
        deps.audit({ cardId, action: "refused", target: ask.tool, bytes: 0, reason: auth.reason });
        return reply(401, auth.reason);
      }
      const u = used.get(cardId) ?? { bytes: 0, reqs: 0 };
      used.set(cardId, u);
      if (++u.reqs > maxReqs) return reply(429, "request limit reached");
      // Read only: one tool, nothing that writes or runs.
      if (ask.tool !== "read_file") return reply(403, "only read_file is available");
      const path = typeof ask.args.path === "string" ? ask.args.path : "";
      const v = checkBridgePath(deps.cfg, path, deps.rootsOf?.(cardId) ?? []);
      if (!v.ok) {
        deps.audit({ cardId, action: "refused", target: path, bytes: 0, reason: v.reason });
        return reply(v.reason === "not found" ? 404 : 403, v.reason);
      }
      let size: number;
      try {
        const st = statSync(v.real);
        if (!st.isFile()) return reply(403, "not a file");
        size = st.size;
      } catch { return reply(404, "not found"); }
      const room = Math.min(deps.cfg.maxFileBytes, maxBytes - u.bytes);
      if (room <= 0) {
        deps.audit({ cardId, action: "refused", target: path, bytes: 0, reason: "byte limit reached" });
        return reply(413, "byte limit reached");
      }
      // Read only `room` bytes: a huge file must not be loaded whole into memory.
      let bytes: Buffer;
      try {
        const fd = openSync(v.real, "r");
        try {
          const chunk = Buffer.alloc(Math.min(room, size));
          bytes = chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, 0));
        } finally { closeSync(fd); }
      } catch { return reply(404, "not readable"); }
      u.bytes += bytes.length;
      deps.audit({ cardId, action: "read", target: path, bytes: bytes.length });
      const cut = bytes.length < size ? `\n[cut: first ${bytes.length} of ${size} bytes]` : "";
      return reply(200, bytes.toString("utf8") + cut);
    },
  };
}

/**
 * The Mac's end of the channel: an outbound WebSocket to the relay, which
 * hands over asks and takes answers. Reconnects with a backoff while on.
 */
export function connectRelay(deps: {
  url: string;
  secret: string;
  reader: ReturnType<typeof createRelayReader>;
  log?: (msg: string) => void;
  WebSocketImpl?: typeof WebSocket;
}) {
  const WS = deps.WebSocketImpl ?? WebSocket;
  let ws: WebSocket | null = null;
  let stopped = false;
  let backoff = 1_000;
  const open = () => {
    if (stopped) return;
    // Bun's WebSocket takes headers: the secret never travels in the URL, where logs keep it.
    ws = new (WS as unknown as new (u: string, o: unknown) => WebSocket)(deps.url, { headers: { authorization: `Bearer ${deps.secret}` } });
    ws.onopen = () => { backoff = 1_000; deps.log?.("mac-bridge relay: connected"); };
    ws.onmessage = (ev) => {
      let ask: RelayAsk;
      try { ask = JSON.parse(String(ev.data)) as RelayAsk; } catch { return; }
      if (!ask || typeof ask.id !== "string" || typeof ask.key !== "string" || typeof ask.tool !== "string") return;
      const args = ask.args && typeof ask.args === "object" ? ask.args : {};
      let answer: RelayAnswer;
      try { answer = deps.reader.answer({ ...ask, args }); } catch { answer = { id: ask.id, status: 503, body: "bridge error" }; }
      ws?.send(JSON.stringify(answer));
    };
    ws.onclose = () => {
      ws = null;
      if (stopped) return;
      setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    };
  };
  open();
  return {
    /** The general switch: closes the channel and refuses every later ask. */
    stop(): void {
      stopped = true;
      deps.reader.kill();
      try { ws?.close(); } catch { /* already closed */ }
    },
    connected: () => ws?.readyState === 1,
  };
}
