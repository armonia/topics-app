/**
 * A scripted Anthropic Messages API for the native runtime
 * (`server/providers/native`), so an E2E can run a REAL server turn with a
 * REAL shell while only the model is fake.
 *
 * The runtime finds it through `env.ANTHROPIC_BASE_URL` of the test server's
 * `$HOME/.claude/settings.json` (`server/providers/native/base-url.ts`, read
 * fresh at every call), and needs a credential file next to it to count as
 * connected (`auth.ts`). `installFakeAnthropic` writes both and gives back the
 * function that puts the previous files back.
 *
 * Each prompt carries `SCEN:<name>`; the round is the number of assistant
 * messages after that prompt, so a script is a list of rounds. A round with no
 * script answers `FINE-<name>` and ends the turn.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface FakeTool {
  name: string;
  input: Record<string, unknown>;
  /**
   * Spread the input JSON over this many ms, in 30 pieces: a model writing a long
   * call. Only for a tool sent with `eager_input_streaming`: without it the API
   * holds the argument back until it is complete, and so does this one (an empty
   * fragment, the wait, then everything at once). This double used to stream
   * anyway, so the tests were green on a row that stayed empty for real.
   */
  argStreamMs?: number;
}
export interface FakeRound {
  text?: string;
  tools?: FakeTool[];
  /** A reasoning block before everything else: its summary, streamed in one delta. */
  thinking?: string;
  /** A `redacted_thinking` block before everything else: no text ever streams for it. */
  redactedThinking?: boolean;
  /** Pause after the reasoning block, before the answer: the reasoning row live alone. */
  afterThinkingMs?: number;
  /** Pause after the last block, before the round ends: the turn live with all its rows. */
  holdMs?: number;
  /**
   * Which pause ends as soon as the test calls `release(scen)` instead of
   * running its full length: the pause stays as the cap. The test goes on the
   * moment it has seen what it needed, so it pays no fixed wait.
   */
  releasable?: "afterThinking" | "hold";
  /**
   * Stream `text` in this many deltas instead of one, `pieceMs` apart: an
   * answer that is half on screen when something happens to the server.
   * Piece `i` (1-based) is `«i»` followed by its slice, so a test can tell
   * which pieces arrived, in which order, and whether any came twice.
   */
  textPieces?: number;
  pieceMs?: number;
  /** Words appended to every piece, for an answer that grows past the screen while something else is tested. */
  pieceFill?: string;
  /**
   * Answer the first `times` requests that reach this round with a bare HTTP
   * `status` (and `retry-after`, seconds or an HTTP date, when given), then play the round as
   * scripted: the API's overload, to see a client try again.
   */
  failFirst?: { status: number; times: number; retryAfterSec?: number | string; body?: string };
  /** The stream index of the round's first block (default 0): a value no client can hold is a broken answer. */
  firstIndex?: number;
  /**
   * The output cap cuts this round while the request's `max_tokens` is below
   * this: the text goes out whole, each tool input stops halfway through its
   * JSON, and the round closes with `stop_reason: "max_tokens"`.
   */
  cutBelow?: number;
  /**
   * The only access token this round accepts: a request carrying any other
   * answers 401 `authentication_error`, as the API does for a revoked token.
   */
  requireToken?: string;
  /** The prompt size the round reports (`usage.input_tokens`); default 10. */
  inputTokens?: number;
  /**
   * The prompt-cache share of the round's usage: tokens read from the cache,
   * tokens written to it, and how many of those were written with the 1h TTL.
   * Absent = the fields are not sent at all.
   */
  cache?: { read: number; creation: number; creation1h: number };
}

/** What the OAuth token endpoint (`/v1/oauth/token`) answers; mutable between tests. */
export interface FakeOAuth {
  status: number;
  /** The JSON body of the answer; `null` = a fresh pair numbered by the call. */
  body: Record<string, unknown> | null;
  /** Wait this long before answering: a renewal in flight. */
  delayMs?: number;
}

/** The text a round with `textPieces` streams, piece by piece. */
export function pieceTexts(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `«${i + 1}» `);
}

export interface FakeAnthropic {
  baseUrl: string;
  /**
   * GET answers by path, for the pages next to the Messages API: the plan's
   * windows (`/api/oauth/usage`), the account engine's dashboard
   * (`/api/proxy-status`). Gets the `authorization` sent, so an answer can
   * depend on the account; mutable between tests. A promise holds the answer
   * until it resolves. Any other path answers `{}`.
   */
  pages: Record<string, (authorization: string) => unknown>;
  /**
   * Every request served: when, for which scenario and round, the conversation
   * it carried (so a test can read the `tool_result` a round was given) and the
   * ids of the `tool_use` blocks it answered with.
   */
  requests: Array<{
    at: number; scen: string; round: number; messages: FakeMessage[]; toolUseIds: string[]; authorization: string; toolNames: string[];
    /** The whole parsed body (system, tools, marks), and the headers as sent: name, value, name, value. */
    body: Record<string, unknown>; rawHeaders: string[];
  }>;
  /** Every call to the OAuth token endpoint, with its parsed JSON body. */
  tokenRequests: Array<{ at: number; body: Record<string, unknown>; headers: Record<string, string | string[] | undefined> }>;
  /** What the OAuth token endpoint answers next. */
  oauth: FakeOAuth;
  /** The address of that endpoint, for `OAUTH_TOKEN_URL_OVERRIDE`. */
  tokenUrl: string;
  /** Ends the releasable pause of the latest round of `scen` (`FakeRound.releasable`). */
  release(scen: string): void;
  /** When the last piece of each tool input went out, by tool name and scenario. */
  inputDoneAt: Map<string, number>;
  close(): Promise<void>;
}

export interface FakeMessage { role: string; content: unknown }

function sse(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

/** The cache fields of `usage`, shaped as the API sends them. */
function cacheUsage(c: FakeRound["cache"]): Record<string, unknown> {
  if (!c) return {};
  return {
    cache_read_input_tokens: c.read,
    cache_creation_input_tokens: c.creation,
    cache_creation: { ephemeral_5m_input_tokens: c.creation - c.creation1h, ephemeral_1h_input_tokens: c.creation1h },
  };
}

function scenarioOf(messages: Array<{ role: string; content: unknown }>): { scen: string; round: number } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const text = typeof m.content === "string"
      ? m.content
      : (Array.isArray(m.content) ? m.content : [])
        .filter((b: { type?: string }) => b.type === "text")
        .map((b: { text?: string }) => b.text ?? "")
        .join("\n");
    const hit = /SCEN:([a-z0-9-]+)/.exec(text);
    if (!hit) continue;
    return { scen: hit[1]!, round: messages.slice(i + 1).filter((x) => x.role === "assistant").length };
  }
  return { scen: "", round: 0 };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startFakeAnthropic(scripts: Record<string, FakeRound[]>): Promise<FakeAnthropic> {
  const requests: FakeAnthropic["requests"] = [];
  const inputDoneAt = new Map<string, number>();
  const failed = new Map<string, number>();
  const tokenRequests: FakeAnthropic["tokenRequests"] = [];
  const oauth: FakeOAuth = { status: 200, body: null };
  const pages: FakeAnthropic["pages"] = {};
  const gates = new Map<string, { opened: Promise<void>; open: () => void }>();
  let n = 0;
  const server: Server = createServer((req, res) => {
    let raw = "";
    // A chunk can end inside a UTF-8 character: decoded one by one, the two halves become U+FFFD.
    req.setEncoding("utf8");
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      if (req.method === "POST" && req.url?.startsWith("/v1/oauth/token")) {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(raw); } catch { /* recorded as empty */ }
        tokenRequests.push({ at: Date.now(), body: parsed, headers: req.headers });
        const k = tokenRequests.length;
        if (oauth.delayMs) await sleep(oauth.delayMs);
        res.writeHead(oauth.status, { "content-type": "application/json" });
        res.end(JSON.stringify(oauth.body ?? { access_token: `fake-renewed-${k}`, refresh_token: `fake-refresh-${k}`, expires_in: 28_800, scope: "user:inference" }));
        return;
      }
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify((await pages[req.url ?? ""]?.(String(req.headers.authorization ?? ""))) ?? {}));
        return;
      }
      let body: { model?: string; messages?: Array<{ role: string; content: unknown }>; tools?: Array<{ name: string; eager_input_streaming?: boolean }>; [k: string]: unknown } = {};
      try { body = JSON.parse(raw); } catch { /* an empty body answers like an unknown scenario */ }
      const { scen, round } = scenarioOf(body.messages ?? []);
      const authorization = String(req.headers.authorization ?? "");
      const record = { at: Date.now(), scen, round, messages: body.messages ?? [], toolUseIds: [] as string[], authorization, toolNames: (body.tools ?? []).map((t) => t.name), body, rawHeaders: req.rawHeaders };
      requests.push(record);
      const spec: FakeRound = scripts[scen]?.[round] ?? { text: scen ? `FINE-${scen}` : "ok" };
      if (spec.requireToken != null && authorization !== `Bearer ${spec.requireToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "OAuth access token has been revoked" } }));
        return;
      }
      if (spec.failFirst) {
        const key = `${scen}:${round}`;
        const seen = failed.get(key) ?? 0;
        if (seen < spec.failFirst.times) {
          failed.set(key, seen + 1);
          res.writeHead(spec.failFirst.status, {
            "content-type": "application/json",
            ...(spec.failFirst.retryAfterSec != null ? { "retry-after": String(spec.failFirst.retryAfterSec) } : {}),
          });
          res.end(spec.failFirst.body ?? JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "scripted failure" } }));
          return;
        }
      }
      // Made before the first byte goes out: whoever releases has seen this round's output.
      let open = () => {};
      const opened = new Promise<void>((r) => { open = r; });
      gates.set(scen, { opened, open });
      const pause = (which: FakeRound["releasable"], ms: number) =>
        spec.releasable === which ? Promise.race([opened, sleep(ms)]) : sleep(ms);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const write = (s: string) => { try { res.write(s); } catch { /* the client went away */ } };
      write(sse("message_start", { message: { id: `msg_${++n}`, type: "message", role: "assistant", content: [], model: body.model ?? "fake", usage: { input_tokens: spec.inputTokens ?? 10, output_tokens: 0, ...cacheUsage(spec.cache) } } }));
      const cut = Number(body.max_tokens) < (spec.cutBelow ?? 0);
      let index = spec.firstIndex ?? 0;
      if (spec.redactedThinking) {
        write(sse("content_block_start", { index, content_block: { type: "redacted_thinking", data: "e2e-encrypted" } }));
        write(sse("content_block_stop", { index }));
        index++;
      }
      if (spec.thinking) {
        write(sse("content_block_start", { index, content_block: { type: "thinking", thinking: "" } }));
        write(sse("content_block_delta", { index, delta: { type: "thinking_delta", thinking: spec.thinking } }));
        write(sse("content_block_delta", { index, delta: { type: "signature_delta", signature: "e2e-signature" } }));
        write(sse("content_block_stop", { index }));
        index++;
      }
      if (spec.afterThinkingMs) await pause("afterThinking", spec.afterThinkingMs);
      if (spec.textPieces) {
        write(sse("content_block_start", { index, content_block: { type: "text", text: "" } }));
        for (const piece of pieceTexts(spec.textPieces)) {
          write(sse("content_block_delta", { index, delta: { type: "text_delta", text: piece + (spec.pieceFill ?? "") } }));
          await sleep(spec.pieceMs ?? 300);
        }
        write(sse("content_block_stop", { index }));
        index++;
      } else if (spec.text) {
        write(sse("content_block_start", { index, content_block: { type: "text", text: "" } }));
        write(sse("content_block_delta", { index, delta: { type: "text_delta", text: spec.text } }));
        write(sse("content_block_stop", { index }));
        index++;
      }
      for (const t of spec.tools ?? []) {
        const id = `toolu_${scen}_${round}_${index}_${n}`;
        record.toolUseIds.push(id);
        write(sse("content_block_start", { index, content_block: { type: "tool_use", id, name: t.name, input: {} } }));
        const whole = JSON.stringify(t.input);
        const json = cut ? whole.slice(0, Math.floor(whole.length / 2)) : whole;
        const eager = body.tools?.find((o) => o.name === t.name)?.eager_input_streaming === true;
        const pieces = t.argStreamMs && eager ? 30 : 1;
        if (t.argStreamMs && !eager) {
          write(sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: "" } }));
          await sleep(t.argStreamMs);
        }
        const size = Math.ceil(json.length / pieces);
        for (let p = 0; p < pieces; p++) {
          write(sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json.slice(p * size, (p + 1) * size) } }));
          if (t.argStreamMs && eager) await sleep(t.argStreamMs / pieces);
        }
        inputDoneAt.set(`${scen}:${t.name}:${index}`, Date.now());
        write(sse("content_block_stop", { index }));
        index++;
      }
      if (spec.holdMs) await pause("hold", spec.holdMs);
      write(sse("message_delta", { delta: { stop_reason: cut ? "max_tokens" : spec.tools?.length ? "tool_use" : "end_turn" }, usage: { output_tokens: 20 } }));
      write(sse("message_stop", {}));
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    pages,
    requests,
    tokenRequests,
    oauth,
    tokenUrl: `http://127.0.0.1:${port}/v1/oauth/token`,
    inputDoneAt,
    release: (scen) => gates.get(scen)?.open(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * THE UNDO THAT NEVER RAN. `installFakeAnthropic` is undone by the spec's
 * `afterAll`, and a job cancelled or killed mid-spec never gets there. On a
 * runner whose `/tmp` outlives the job (the permanent node) the fake credential
 * stays in the test HOME, the native runtime reads as connected, and every
 * later chat without a pinned runtime goes to it and waits on a dead port:
 * four reds on 13/11 in specs that never touch the engine. The global setup
 * calls this before the server starts. Only what this file writes is taken
 * away: the token it names and the loopback base URL it set.
 */
export function removeStaleFakeAnthropic(home: string): void {
  const dir = join(home, ".claude");
  const credentials = join(dir, ".credentials.json");
  try {
    if (readFileSync(credentials, "utf8").includes(FAKE_ACCESS_TOKEN)) rmSync(credentials, { force: true });
  } catch { /* no file: nothing left over */ }
  const settingsPath = join(dir, "settings.json");
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { env?: Record<string, unknown> };
    const url = settings.env?.ANTHROPIC_BASE_URL;
    if (typeof url === "string" && /^http:\/\/(127\.0\.0\.1|localhost):/.test(url)) {
      delete settings.env!.ANTHROPIC_BASE_URL;
      writeFileSync(settingsPath, JSON.stringify(settings));
    }
  } catch { /* no file or not JSON: nothing of ours */ }
}

const FAKE_ACCESS_TOKEN = "e2e-fake-access";

/**
 * Points the test server's native runtime at `baseUrl` with a fake credential.
 * The Keychain is off on the test server (`TOPICS_CREDENTIALS_KEYCHAIN=0` in
 * `testServerEnv`), so the fake file is the only credential it can find, and
 * its far expiry means no refresh is ever attempted. Returns the undo.
 */
export function installFakeAnthropic(home: string, baseUrl: string): () => void {
  const dir = join(home, ".claude");
  mkdirSync(dir, { recursive: true });
  const settingsPath = join(dir, "settings.json");
  // Merged, not replaced: whatever else the server keeps there stays readable.
  let settings: { env?: Record<string, unknown> } = {};
  try { settings = JSON.parse(readFileSync(settingsPath, "utf8")); } catch { /* no file yet */ }
  const files = {
    [settingsPath]: JSON.stringify({ ...settings, env: { ...settings.env, ANTHROPIC_BASE_URL: baseUrl } }),
    [join(dir, ".credentials.json")]: JSON.stringify({
      claudeAiOauth: {
        accessToken: FAKE_ACCESS_TOKEN,
        refreshToken: "e2e-fake-refresh",
        expiresAt: 4_102_444_800_000,
        scopes: ["user:inference"],
        subscriptionType: "max",
      },
    }),
  };
  const previous = new Map<string, string | null>();
  for (const [path, content] of Object.entries(files)) {
    previous.set(path, existsSync(path) ? readFileSync(path, "utf8") : null);
    writeFileSync(path, content);
  }
  return () => {
    for (const [path, content] of previous) {
      if (content === null) rmSync(path, { force: true });
      else writeFileSync(path, content);
    }
  };
}
