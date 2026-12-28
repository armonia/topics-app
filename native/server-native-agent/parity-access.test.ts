/**
 * The Rust credentials, API address, model catalog, usage windows and MCP
 * against the TypeScript modules: the same ops, the same fixtures, the same fake
 * servers on 127.0.0.1, answers and files compared. Temporary HOMEs only.
 *
 *   cargo build --manifest-path native/server-native-agent/Cargo.toml
 *   bun test ./native/server-native-agent/parity-access.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-access-")));
const RUST = join(import.meta.dir, "target", "debug", "driver_access");
const HOUR = 3_600_000;

type Env = Record<string, string>;
type Side = "bun" | "rust";
const SIDES: Side[] = ["bun", "rust"];

class Driver {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = "";
  stderr: Promise<string>;
  constructor(readonly side: Side, env: Env) {
    const cmd = side === "rust" ? [RUST] : [process.execPath, join(import.meta.dir, "driver-access.ts")];
    this.proc = Bun.spawn(cmd, { env, cwd: import.meta.dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    this.stderr = new Response(this.proc.stderr as ReadableStream).text();
  }
  async call(op: string, args: unknown = {}): Promise<any> {
    const stdin = this.proc.stdin as import("bun").FileSink;
    stdin.write(JSON.stringify({ op, args }) + "\n");
    stdin.flush();
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        return JSON.parse(line).out;
      }
      const { done, value } = await this.reader.read();
      if (done) throw new Error(`${this.side} driver died: ${await this.stderr}`);
      this.buffer += new TextDecoder().decode(value);
    }
  }
  async close(): Promise<string> {
    (this.proc.stdin as import("bun").FileSink).end();
    await this.proc.exited;
    return this.stderr;
  }
}

let homes = 0;
function newHome(): string {
  const home = join(root, `home-${++homes}`);
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".jcode"), { recursive: true });
  return home;
}

function baseEnv(home: string, extra: Env = {}): Env {
  return {
    PATH: process.env.PATH ?? "", HOME: home, USER: "someone", NODE_ENV: "test", TZ: "UTC",
    DATA_DIR: join(home, "data"), APP_DATA_DIR: join(home, "app"), TOPICS_HOME: join(home, ".topics"),
    ...extra,
  };
}

/** One world per side, built the same way, so what each writes can be compared. */
async function pair<T>(env: (home: string, side: Side) => Env, scenario: (d: Driver, home: string, side: Side) => Promise<T>): Promise<T> {
  const results: T[] = [];
  for (const side of SIDES) {
    const home = newHome();
    const driver = new Driver(side, baseEnv(home, env(home, side)));
    try {
      const out = await scenario(driver, home, side);
      results.push(JSON.parse(JSON.stringify(out ?? null).replaceAll(home, "~HOME")));
    } finally { await driver.close(); }
  }
  expect(results[1]!).toEqual(results[0]!);
  return results[0]!;
}

const noEnv = () => ({});
const credsPath = (home: string) => join(home, ".claude", ".credentials.json");
const jcodePath = (home: string) => join(home, ".jcode", "auth.json");
const put = (path: string, doc: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc)); };
const claudeDoc = (access: string, refresh: string | null, expiresAt: number, extra: object = {}) =>
  ({ claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt, ...extra }, mcpOAuth: { keep: "me" } });
const fileState = (path: string) => existsSync(path)
  ? { text: readFileSync(path, "utf8").replace(/(?<="expires(At)?":\s?)\d{13}/g, '"T"'), mode: statSync(path).mode & 0o777 }
  : null;
const leftovers = (home: string) => readdirSync(join(home, ".claude")).sort();

// ---- fake servers ----------------------------------------------------------

const servers: Array<{ stop(force?: boolean): void }> = [];
function serve(fetch: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, fetch });
  servers.push(server);
  return { server, url: `http://127.0.0.1:${server.port}` };
}

/** A token endpoint that rotates the pair and records what it was sent. */
function tokenServer(opts: { status?: number; body?: unknown; delayMs?: number; onRequest?: () => void } = {}) {
  const seen: Array<{ headers: Record<string, string>; body: string }> = [];
  let generation = 0;
  const { url } = serve(async (req) => {
    const headers: Record<string, string> = {};
    for (const h of ["content-type", "accept", "user-agent", "anthropic-beta"]) headers[h] = req.headers.get(h) ?? "";
    seen.push({ headers, body: await req.text() });
    opts.onRequest?.();
    if (opts.delayMs) await Bun.sleep(opts.delayMs);
    if (opts.status) return new Response(String(opts.body), { status: opts.status });
    const n = ++generation;
    return Response.json(opts.body ?? { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 28800, scope: "a b" });
  });
  return { url: `${url}/v1/oauth/token`, seen };
}

/** A fake `security`: one JSON file per account in `$KC`; `KC_FAIL` refuses writes. */
function securityScript(): string {
  const path = join(root, "bin", "security");
  put(path, `#!/bin/sh
cmd=$1; shift
acct=""; secret=0; value=""
while [ $# -gt 0 ]; do
  case "$1" in
    -a) acct=$2; shift 2;;
    -s) shift 2;;
    -w) if [ "$cmd" = add-generic-password ]; then value=$2; shift 2; else secret=1; shift; fi;;
    *) shift;;
  esac
done
echo "$cmd $acct $secret" >> "$KC/calls"
if [ "$cmd" = add-generic-password ]; then
  if [ -e "$KC/fail" ]; then echo "keychain is locked" >&2; exit 1; fi
  printf '%s' "$value" > "$KC/item-$acct"; exit 0
fi
if [ -n "$acct" ]; then f="$KC/item-$acct"; else f=$(ls "$KC"/item-* 2>/dev/null | head -1); fi
[ -n "$f" ] && [ -f "$f" ] || { echo "not found" >&2; exit 44; }
if [ $secret = 1 ]; then cat "$f"; echo; else echo "    \\"acct\\"<blob>=\\"\${f##*/item-}\\""; fi
`);
  chmodSync(path, 0o755);
  return path;
}
const keychainEnv = (home: string): Env => {
  mkdirSync(join(home, "kc"), { recursive: true });
  const bin = securityScript();
  return { DRIVER_DARWIN: "1", TOPICS_CREDENTIALS_KEYCHAIN: "1", KC: join(home, "kc"), DRIVER_SECURITY: bin, PATH: `${dirname(bin)}:${process.env.PATH}` };
};

beforeAll(() => { expect(existsSync(RUST)).toBe(true); });
afterAll(() => {
  for (const s of servers) s.stop(true);
  rmSync(root, { recursive: true, force: true });
});

// ---- pure functions --------------------------------------------------------

describe("pure functions", () => {
  test("the loopback rule for the token and usage overrides", async () => {
    await pair(noEnv, async (d) => {
      const out = [];
      for (const raw of ["http://127.0.0.1:41234/token", "http://localhost:8080/t", "http://[::1]:9/t", "http://127.1/t",
        "https://evil.example/token", "https://evil.example/127.0.0.1/token", "https://127.0.0.1@evil.example/token",
        "http://localhost.evil.example/", "http://0.0.0.0/", "", "not-a-url", null]) out.push(await d.call("tokenUrl", { raw }));
      return out;
    });
  });

  test("usage windows, dates and holds", async () => {
    await pair(noEnv, async (d) => {
      const out = [];
      const dates = ["2026-12-24T10:00:00Z", "2026-12-24T10:00:00.123456+00:00", "2026-12-24T10:00:00+02:00", "2026-12-24T10:00:00-0530",
        "2026-12-24", "2026-12-24T10:00", "2026-12-24T10:00:00", "soon", "", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z", "2026-12-24T24:00:00Z", "2026-12-24T24:00:01Z",
        "2026-12-24t10:00:00z", "2026-12-24T10:00:60Z"];
      for (const at of dates) out.push(await d.call("parseUsage", { json: { five_hour: { utilization: 50, resets_at: at } } }));
      for (const json of [null, 3, "x", {}, { five_hour: { utilization: "9" } }, { seven_day: { utilization: 1.5 } }]) out.push(await d.call("parseUsage", { json }));
      const w = (utilization: number, hours: number) => ({ utilization, resets_at: new Date(Date.UTC(2030, 0, 1) + hours * HOUR).toISOString() });
      for (const json of [{ five_hour: w(100, 1) }, { five_hour: w(98, 1) }, { five_hour: w(99, 1), seven_day: w(100, 50) },
        { five_hour: w(100, 50), seven_day: w(100, 1) }, { five_hour: w(100, 1), seven_day: w(100, 1) }]) {
        out.push(await d.call("holdFromUsage", { json, now: Date.UTC(2029, 0, 1) }));
      }
      out.push(await d.call("holdFromUsage", { json: { five_hour: w(100, 0) }, now: Date.UTC(2031, 0, 1) }));
      return out;
    });
  });

  test("model catalog: body, merge, windows, served ids, newest", async () => {
    await pair(noEnv, async (d) => {
      const out: unknown[] = [];
      const body = { data: [
        { id: " claude-opus-5-9 ", created_at: "2027-01-01", max_input_tokens: 1_000_000 },
        { id: "claude-sonnet-5-9", lifecycle: "deprecated" }, { id: "claude-sonnet-6", deprecated_at: "x" },
        { id: "claude-haiku-6", max_input_tokens: -1, deprecated_at: "" }, { id: "" }, { id: 4 }, null,
        { id: "claude-fable-5-3", lifecycle: "retired" }, { id: "claude-mythos-9", max_input_tokens: 5 },
      ] };
      for (const b of [body, {}, { data: 1 }, null]) out.push(await d.call("modelsFromBody", { body: b }));
      const live = ["claude-opus-5-9", "claude-haiku-6", "claude-mythos-9", "claude-opus-5-7", "claude-opus-4-1", "gpt-9",
        "claude-sonnet-6-20270101", "claude-opus-5-9"];
      for (const l of [live, [], ["claude-haiku-5-5"]]) out.push(await d.call("catalog", { live: l }));
      out.push(await d.call("merge", { fixed: ["claude-opus-5", "claude-opus-5[1m]", "junk"], live }));
      out.push(await d.call("declared", {
        models: ["claude-opus-5-6", "claude-opus-5-6[1m]", "claude-haiku-4-5", "claude-sonnet-5", "other"],
        rows: [{ id: "claude-opus-5-6", maxInputTokens: 1_000_000 }, { id: "claude-haiku-4-5-20251001", maxInputTokens: 200_000 },
          { id: "claude-sonnet-5", maxInputTokens: null }],
      }));
      for (const requested of ["opus", " Sonnet[1m] ", "haiku", "haiku[1m]", "fable", "mythos", "claude-opus-5-6", "claude-opus-5-9[1m]",
        "claude-opus-9", "claude-opus-9[1m]", "claude-haiku-4-5", "claude-haiku-9[1m]", "claude-mythos-1", "gpt-5", "claude-3-7-sonnet", ""]) {
        out.push(await d.call("served", { requested, live: ["claude-opus-5-9"] }));
      }
      for (const family of ["opus", "sonnet", "haiku", "fable"]) out.push(await d.call("newest", { family }));
      // Never calls out under NODE_ENV=test.
      out.push(await d.call("liveModels"));
      return out;
    });
  });

  test("cli version and user agent", async () => {
    const versions = join(root, "versions");
    for (const v of ["2.1.284", "2.1.1000", "junk", "3.0", "2.1.999-beta"]) mkdirSync(join(versions, v), { recursive: true });
    await pair(noEnv, async (d) => [
      await d.call("userAgent", { dir: versions }),
      await d.call("pickVersion", { installed: ["2.1.0", "2.0.999"] }),
      await d.call("pickVersion", { installed: ["2.2.0", "10.0.0", "9.9.9", "2.2"] }),
    ]);
    await pair(noEnv, async (d) => d.call("userAgent", { dir: join(root, "nowhere") }));
  });

  test("base url: variable, settings file, default; the cwd header stays off the API", async () => {
    const cases: Array<[string | null, string | null]> = [
      [null, null], ["  http://127.0.0.1:9999//  ", null], [null, '{"env":{"ANTHROPIC_BASE_URL":" http://proxy.local/x/ "}}'],
      ["http://a", '{"env":{"ANTHROPIC_BASE_URL":"http://b"}}'], ["   ", '{"env":{"ANTHROPIC_BASE_URL":""}}'],
      [null, "not json"], [null, '{"env":{"ANTHROPIC_BASE_URL":3}}'],
    ];
    for (const [variable, settings] of cases) {
      await pair(() => (variable === null ? {} : { ANTHROPIC_BASE_URL: variable }), async (d, home) => {
        if (settings !== null) put(join(home, ".claude", "settings.json"), settings);
        return [await d.call("baseUrl"), await d.call("messagesUrl"), await d.call("cwdHeader", { workspace: "/w/città (1)'*!~ #?&" }),
          await d.call("cwdHeader", { workspace: "" }), await d.call("cwdHeader", {})];
      });
    }
  });

  test("MCP names, challenges, metadata urls and content", async () => {
    await pair(noEnv, async (d) => {
      const out: unknown[] = [];
      for (const [server, tool] of [["a b", "c.d"], ["é😀", "x"], ["s", "t".repeat(200)]]) out.push(await d.call("toolName", { server, tool }));
      for (const header of [null, "", "Bearer", "bearer  ", "Bearerx", "Basic realm=\"x\"",
        'Bearer resource_metadata="http://h/.well-known/x", scope="a b", error="invalid_token"', 'BEARER scope = "" , Scope="no"']) {
        out.push(await d.call("wwwAuth", { header }));
      }
      for (const issuer of ["https://h.example", "https://h.example/", "https://h.example:8443/tenant/a//", "nonsense"]) {
        out.push(await d.call("metadataUrls", { issuer }));
      }
      for (const result of [null, {}, { content: "text" }, { content: 3 }, { content: [] },
        { content: [{ type: "text", text: "a" }, { type: "image", data: "QQ==", mimeType: "image/png" }, { type: "resource" },
          { type: "image", data: "QQ==" }, { type: "text" }, {}, null, { type: "" }] }]) {
        out.push(await d.call("flatten", { result }));
      }
      return out;
    });
  });
});

// ---- credentials -----------------------------------------------------------

describe("credentials", () => {
  test("which credential is read, from either format", async () => {
    const now = Date.now();
    const docs: Array<[unknown, unknown]> = [
      [null, null], ["garbage", null], [claudeDoc("a", "r", now + HOUR, { scopes: ["x"], subscriptionType: "max", rateLimitTier: "t" }), null],
      [claudeDoc("a", null, now - HOUR), null], [{ claudeAiOauth: { accessToken: "a" } }, null],
      [claudeDoc("", "r", now + HOUR), { anthropic_accounts: [{ access: "j", refresh: "jr", expires: String(now + HOUR) }] }],
      [claudeDoc("old", "r", now - HOUR), { anthropic_accounts: [{ access: "j", refresh: "jr", expires: now + HOUR }] }],
      [claudeDoc("newer", "r", now - HOUR), { anthropic_accounts: [{ access: "j", refresh: "jr", expires: now - 2 * HOUR }] }],
      [{ anthropic_accounts: [] }, { anthropic_accounts: [{ access: "j" }] }],
    ];
    for (const [claude, jcode] of docs) {
      await pair(noEnv, async (d, home) => {
        if (claude !== null) put(credsPath(home), claude);
        if (jcode !== null) put(jcodePath(home), jcode);
        const read = await d.call("read");
        if (read) read.expiresAt = Math.round((read.expiresAt - now) / 1000);
        return [read, await d.call("has"), await d.call("hasAtBoot"), await d.call("loginSource")];
      });
    }
  });

  test("writing keeps the rest of the file, its format and 0600", async () => {
    const next = { accessToken: "n", refreshToken: "nr", expiresAt: 123 };
    const docs: unknown[] = [
      claudeDoc("a", "r", 1, { scopes: ["x"], subscriptionType: "max" }),
      { anthropic_accounts: [{ access: "a", refresh: "r", expires: 1, label: "one" }, { access: "b" }], "10": 1, "2": [], n: 1.5, o: {} },
      { other: true }, "garbage", null, "null", "[1]", "3",
    ];
    for (const doc of docs) {
      await pair(noEnv, async (d, home) => {
        if (doc !== null) put(credsPath(home), doc);
        const out = await d.call("write", { path: credsPath(home), creds: next });
        return [out, fileState(credsPath(home)), leftovers(home)];
      });
    }
  });

  test("a renewal: the request, the saved file, no lock left", async () => {
    const requests: unknown[] = [];
    await pair((_, side) => ({ OAUTH_TOKEN_URL_OVERRIDE: (tokens[side] = tokenServer()).url }), async (d, home, side) => {
      put(credsPath(home), claudeDoc("old", "r0", 1, { scopes: ["x"], subscriptionType: "max" }));
      const out = [await d.call("getToken"), await d.call("getToken"), fileState(credsPath(home)), leftovers(home)];
      requests.push(tokens[side]!.seen);
      expect(out[0]).toEqual({ token: "access-1" });
      return out;
    });
    expect(requests[1]).toEqual(requests[0]);
  });
  const tokens: Partial<Record<Side, ReturnType<typeof tokenServer>>> = {};

  for (const [name, opts] of [
    ["refused", { status: 400, body: '{"error":"invalid_grant"}' }],
    ["a long refusal", { status: 500, body: "é".repeat(500) }],
    ["a 200 without an access token", { body: { expires_in: 10 } }],
    ["no refresh token or scope in the answer", { body: { access_token: "only", expires_in: "60" } }],
  ] as const) {
    test(`a renewal answered with ${name}`, async () => {
      await pair(() => ({ OAUTH_TOKEN_URL_OVERRIDE: tokenServer(opts).url }), async (d, home) => {
        put(credsPath(home), claudeDoc("old", "r0", 1, { scopes: ["x"] }));
        return [await d.call("getToken"), fileState(credsPath(home)), leftovers(home)];
      });
    });
  }

  test("no login, a setup token, ten callers, a stale lock", async () => {
    const server = tokenServer({ delayMs: 100 });
    await pair(() => ({ OAUTH_TOKEN_URL_OVERRIDE: server.url }), async (d) => d.call("getToken"));
    await pair(() => ({ OAUTH_TOKEN_URL_OVERRIDE: server.url }), async (d, home) => {
      put(credsPath(home), claudeDoc("setup", null, 1));
      return d.call("getToken");
    });
    expect(server.seen).toHaveLength(0);
    for (const side of SIDES) {
      const s = tokenServer({ delayMs: 100 });
      const home = newHome();
      put(credsPath(home), claudeDoc("old", "r0", 1));
      put(`${credsPath(home)}.lock`, { pid: 1, at: Date.now() - 31_000 });
      const d = new Driver(side, baseEnv(home, { OAUTH_TOKEN_URL_OVERRIDE: s.url }));
      const out = await d.call("getTokens", { n: 10 });
      await d.close();
      expect(out).toEqual(Array(10).fill({ token: "access-1" }));
      expect(s.seen).toHaveLength(1);
      expect(leftovers(home)).toEqual([".credentials.json"]);
    }
  });

  test("Bun and Rust contending on one file make ONE renewal", async () => {
    for (let round = 0; round < 3; round++) {
      const home = newHome();
      let lockSeen = "";
      let lockMode = 0;
      const server = tokenServer({
        delayMs: 1_500,
        onRequest: () => {
          lockSeen = readFileSync(`${credsPath(home)}.lock`, "utf8");
          lockMode = statSync(`${credsPath(home)}.lock`).mode & 0o777;
        },
      });
      put(credsPath(home), claudeDoc("old", "r0", 1));
      const env = baseEnv(home, { OAUTH_TOKEN_URL_OVERRIDE: server.url });
      // Alternate who starts first, so each side gets to hold the lock.
      const sides: Side[] = Array.from({ length: 8 }, (_, i) => SIDES[(i + round) % 2]!);
      const drivers = sides.map((s) => new Driver(s, env));
      const out = await Promise.all(drivers.map((d) => d.call("getToken")));
      await Promise.all(drivers.map((d) => d.close()));
      expect(out).toEqual(Array(8).fill({ token: "access-1" }));
      expect(server.seen).toHaveLength(1);
      expect(lockSeen).toMatch(/^\{"pid":\d+,"at":\d{13}\}$/);
      expect(lockMode).toBe(0o600);
      expect(leftovers(home)).toEqual([".credentials.json"]);
    }
  }, 30_000);

  for (const holder of SIDES) {
    test(`a lock held by ${holder} makes the other side wait and reuse its pair`, async () => {
      const waiter: Side = holder === "bun" ? "rust" : "bun";
      const home = newHome();
      const started = Promise.withResolvers<void>();
      const server = tokenServer({ delayMs: 2_000, onRequest: () => started.resolve() });
      put(credsPath(home), claudeDoc("old", "r0", 1));
      const env = baseEnv(home, { OAUTH_TOKEN_URL_OVERRIDE: server.url });
      const first = new Driver(holder, env);
      const holding = first.call("getToken");
      await started.promise;
      expect(existsSync(`${credsPath(home)}.lock`)).toBe(true);
      const second = new Driver(waiter, env);
      expect(await second.call("getToken")).toEqual({ token: "access-1" });
      expect(await holding).toEqual({ token: "access-1" });
      expect(server.seen).toHaveLength(1);
      await Promise.all([first.close(), second.close()]);
    }, 20_000);
  }

  test("recovery after a 401", async () => {
    for (const [access, status] of [["other", 0], ["stale", 0], ["stale", 400], [null, 0]] as const) {
      await pair(() => ({ OAUTH_TOKEN_URL_OVERRIDE: tokenServer(status ? { status, body: "no" } : {}).url }), async (d, home) => {
        if (access) put(credsPath(home), claudeDoc(access, "r0", Date.now() + HOUR));
        const out = await d.call("recover", { stale: "stale" });
        return [out, fileState(credsPath(home))];
      });
    }
  });

  test("a spent account is skipped until its reset, then all are spent", async () => {
    const now = Date.now();
    const until = Date.UTC(2031, 0, 1);
    await pair(noEnv, async (d, home) => {
      put(credsPath(home), claudeDoc("one", "r1", now + HOUR));
      put(jcodePath(home), { anthropic_accounts: [{ access: "two", refresh: "r2", expires: now + HOUR }] });
      return [
        await d.call("switch", { stale: "nobody", untilMs: until }),
        await d.call("switch", { stale: "one", untilMs: until }),
        await d.call("switch", { stale: "two", untilMs: until + HOUR }),
        await d.call("getToken"),
        await d.call("recover", { stale: "one" }),
        await d.call("read").then((r) => r.accessToken),
      ];
    });
  });

  const kcItem = (access: string, expiresAt: number) =>
    JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: "kc-r", expiresAt, subscriptionType: "max" }, mcpOAuth: { keep: "me" } });

  test("Keychain: first candidate, blank item, account, write back", async () => {
    await pair(keychainEnv, async (d, home) => {
      const kc = join(home, "kc");
      put(join(kc, "item-aaa-unknown"), JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 } }));
      put(join(kc, "item-someone"), kcItem("kc-live", Date.now() + 5 * HOUR));
      put(credsPath(home), claudeDoc("file-revoked", "fr", 1));
      const out: unknown[] = [await d.call("getToken"), await d.call("loginSource"), await d.call("has"), await d.call("hasAtBoot"), await d.call("has")];
      out.push(await d.call("write", { path: "keychain:Claude Code-credentials", creds: { accessToken: "renewed", refreshToken: "rr", expiresAt: 123 } }));
      out.push(readFileSync(join(kc, "item-someone"), "utf8"), readFileSync(join(kc, "item-aaa-unknown"), "utf8"));
      out.push(readFileSync(join(kc, "calls"), "utf8"));
      return out;
    });
  });

  test("Keychain: renewal locks beside the CLI's file and writes to the item", async () => {
    await pair((home) => ({ ...keychainEnv(home), OAUTH_TOKEN_URL_OVERRIDE: tokenServer().url }), async (d, home) => {
      put(join(home, "kc", "item-someone"), kcItem("old", 1));
      return [await d.call("getToken"), readFileSync(join(home, "kc", "item-someone"), "utf8").replace(/\d{13}/, "T"), leftovers(home)];
    });
  });

  test("a renewal the disk refused stays in memory and is saved later", async () => {
    await pair((home) => ({ ...keychainEnv(home), OAUTH_TOKEN_URL_OVERRIDE: tokenServer().url }), async (d, home) => {
      const item = join(home, "kc", "item-someone");
      put(item, kcItem("old", 1));
      put(join(home, "kc", "fail"), "");
      const out: unknown[] = [await d.call("getToken"), await d.call("unsaved"), await d.call("getToken"), readFileSync(item, "utf8")];
      rmSync(join(home, "kc", "fail"));
      out.push(await d.call("getToken"), await d.call("unsaved"), readFileSync(item, "utf8").replace(/\d{13}/, "T"));
      return out;
    });
  });

  for (const change of ["a new login", "a logout"]) {
    test(`an unsaved pair gives way to ${change}`, async () => {
      await pair((home) => ({ ...keychainEnv(home), OAUTH_TOKEN_URL_OVERRIDE: tokenServer().url }), async (d, home) => {
        const item = join(home, "kc", "item-someone");
        put(item, kcItem("old", 1));
        put(join(home, "kc", "fail"), "");
        const out: unknown[] = [await d.call("getToken")];
        rmSync(join(home, "kc", "fail"));
        if (change === "a logout") rmSync(item);
        else put(item, kcItem("fresh", Date.now() + 5 * HOUR).replace("kc-r", "other-chain"));
        out.push(await d.call("getToken"), await d.call("unsaved"), existsSync(item));
        return out;
      });
    });
  }
});

// ---- usage, models and the engine over HTTP --------------------------------

describe("usage, model list and account engine", () => {
  const windows = (u: number) => ({ five_hour: { utilization: u, resets_at: "2031-01-01T00:00:00Z" }, seven_day: null });

  test("fetch, saturation, release and the 401 retry", async () => {
    for (const mode of ["spent", "free", "down", "401", "401-dead"]) {
      let utilization = mode === "free" ? 10 : 100;
      const seen: string[] = [];
      const api = serve((req) => {
        const auth = req.headers.get("authorization")!;
        seen.push(`${auth} ${req.headers.get("anthropic-beta")}`);
        if (mode === "down") return new Response("no", { status: 503 });
        if (mode.startsWith("401") && auth === "Bearer stale") return new Response("", { status: 401 });
        return Response.json(windows(utilization));
      });
      await pair(() => ({ OAUTH_USAGE_URL_OVERRIDE: `${api.url}/usage` }), async (d, home) => {
        seen.length = 0;
        utilization = mode === "free" ? 10 : 100;
        if (mode !== "401-dead") put(credsPath(home), claudeDoc("good", "r", Date.now() + HOUR));
        const token = mode.startsWith("401") ? "stale" : "good";
        const out: unknown[] = [await d.call("fetchUsage", { token }), await d.call("saturation", { token }), await d.call("hold")];
        utilization = 5;
        out.push(await d.call("releaseFreed", { token }), await d.call("hold"), [...seen]);
        return out;
      });
    }
  });

  test("the account engine: free account, holds, giving up, the lift", async () => {
    const now = Date.now();
    let limited = false;
    const engine = serve((req) => {
      if (new URL(req.url).pathname === "/api/profiles") {
        return Response.json({ profiles: [{ limited: true }, { limited, disabled: false, cap: { over: false } }, { limited: false, expired: true }] });
      }
      return Response.json({ recentEvents: [{ type: "cap-hold", ts: now - 1000, until: now + 5000 }, { type: "cap-hold", ts: now - 9000, until: now + 9000 },
        { type: "cap-exhausted", ts: now }, null, { type: "cap-hold" }] });
    });
    const env = () => ({ ANTHROPIC_BASE_URL: engine.url, TOPICS_SWITCHBOARD_URL: `${engine.url}/` });
    await pair(env, async (d) => {
      limited = false;
      const out: unknown[] = [await d.call("engineFree"), await d.call("holdUntil", { since: now }), await d.call("holdUntil", { since: now + HOUR }),
        await d.call("gaveUp", { since: now - 500, answeredAt: now + 100 }), await d.call("gaveUp", { since: now + HOUR, answeredAt: now })];
      await d.call("observe", { json: windows(100) });
      out.push(await d.call("hold"), await d.call("releaseEngine"), await d.call("hold"));
      // The same wall read again is not re-armed while the engine has room.
      await d.call("observe", { json: windows(100) });
      out.push(await d.call("hold"));
      limited = true;
      await d.call("observe", { json: windows(100) });
      out.push(await d.call("hold"), await d.call("engineFree"), await d.call("releaseEngine"));
      return out;
    });
    await pair(() => ({ ANTHROPIC_BASE_URL: "https://elsewhere.example", TOPICS_SWITCHBOARD_URL: engine.url }), async (d) => [
      await d.call("engineFree"), await d.call("holdUntil", { since: now }),
    ]);
  });

  test("the live model list: asked once, with the CLI's headers; a failure is the hand list", async () => {
    for (const status of [200, 500]) {
      const seen: unknown[] = [];
      const api = serve((req) => {
        const url = new URL(req.url);
        seen.push([url.pathname, url.search, ...["authorization", "anthropic-version", "anthropic-beta", "user-agent"].map((h) => req.headers.get(h))]);
        return status === 200 ? Response.json({ data: [{ id: "claude-opus-6", max_input_tokens: 7 }] }) : new Response("no", { status });
      });
      await pair(() => ({ ANTHROPIC_BASE_URL: api.url, NODE_ENV: "production" }), async (d, home) => {
        seen.length = 0;
        put(credsPath(home), claudeDoc("tok", "r", Date.now() + HOUR));
        return [await d.call("liveModels"), await d.call("liveModels"), await d.call("newest", { family: "opus" }), [...seen]];
      });
    }
  });
});

// ---- MCP -------------------------------------------------------------------

type McpMode = { sse?: boolean; dead?: number; listChanged?: boolean; auth?: () => string | null };

/** A Streamable HTTP MCP server with a session it can forget. */
function mcpServer(mode: McpMode = {}) {
  let session = 0;
  let forgotten = false;
  let tools = ["echo", "mount", "boom"];
  const log: string[] = [];
  const { url } = serve(async (req) => {
    const required = mode.auth?.();
    const given = req.headers.get("authorization");
    const msg = (await req.json()) as any;
    log.push(`${msg.method} ${req.headers.get("mcp-session-id") ?? "-"} ${given ?? "-"} ${req.headers.get("x-extra") ?? "-"}`);
    if (required && given !== required) return new Response("", { status: 401, headers: { "www-authenticate": "Bearer" } });
    if (msg.id === undefined) return new Response(null, { status: 202 });
    if (msg.method === "initialize") { session++; forgotten = false; }
    else if (forgotten) return new Response(mode.dead === 400 ? "Bad Request: Server not initialized" : "Session not found", { status: mode.dead ?? 404 });
    const answer = (body: object) => {
      const headers = { "mcp-session-id": `s${session}` };
      if (!mode.sse) return Response.json({ jsonrpc: "2.0", id: msg.id, ...body }, { headers });
      const token = msg.params?._meta?.progressToken;
      const said = token ? `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 1, message: " page one " } })}\r\n\r\n` : "";
      const data = `: ping\r\n\r\n${said}data: {"jsonrpc":"2.0","method":"progress"}\r\n\r\ndata: not json\r\n\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body })}\r\n\r\n`;
      return new Response(data, { headers: { ...headers, "content-type": "text/event-stream" } });
    };
    switch (msg.method) {
      case "initialize":
        return answer({ result: { capabilities: { tools: { listChanged: mode.listChanged ?? false }, prompts: {} }, serverInfo: { name: "fake" } } });
      case "tools/list":
        return answer({ result: { tools: tools.map((name) => ({ name, ...(name === "echo" ? {
          description: "Repeats.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text", 1, null] } } : {}) })) } });
      case "prompts/list": return answer({ result: { prompts: [{ name: "sum" }, { name: "" }] } });
      default: {
        const { name, arguments: args } = msg.params;
        if (name === "boom") return answer({ error: { code: -32000, message: "it broke" } });
        if (name === "mount") tools = [...tools, "mounted"];
        if (args?.forget) forgotten = true;
        return answer({ result: { isError: Boolean(args?.fail), content: [{ type: "text", text: `${name}: ${args?.text ?? ""}` }] } });
      }
    }
  });
  return { url: `${url}/mcp`, log, reset: () => { session = 0; forgotten = false; tools = ["echo", "mount", "boom"]; log.length = 0; } };
}

function stdioServer(): string {
  const path = join(root, "stdio-server.mjs");
  put(path, `
let buf = "";
process.stdin.setEncoding("utf-8");
const mode = process.argv[2];
process.stdout.write("noise on stdout\\n");
process.stdin.on("data", (c) => {
  buf += c; let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    if (m.id === undefined) continue;
    const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }) + "\\n");
    if (mode === "refuse") send({ error: { code: -1, message: "no thanks" } });
    else if (m.method === "initialize") send({ result: { capabilities: { tools: {} }, serverInfo: { name: "pipe" } } });
    else if (m.method === "tools/list") send(mode === "nolist" ? { error: { message: "cannot" } } : { result: { tools: [{ name: "env" }, { name: "die" }] } });
    else if (m.params.name === "die") process.exit(3);
    else if (m.params._meta) {
      const told = [{ progress: 1, total: 3, message: "Reading" }, { progress: 0.5, total: 1 }, { progress: 7 }];
      const next = () => {
        const params = told.shift();
        if (!params) return send({ result: { content: [{ type: "text", text: "read" }] } });
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: m.params._meta.progressToken, ...params } }) + "\\n");
        setTimeout(next, 400);
      };
      next();
    }
    else send({ result: { content: [{ type: "text", text: [process.env.FROM_DEF, process.env.GATEWAY_TOKEN ?? "no-token", process.env.USER].join(" ") }] } });
  }
});
`);
  return path;
}

describe("MCP", () => {
  test("stdio: handshake, environment, a dying server, refusals", async () => {
    const script = stdioServer();
    const def = (mode: string) => ({ type: "stdio", command: process.execPath, args: [script, mode], env: { FROM_DEF: "yes" } });
    await pair(() => ({ GATEWAY_TOKEN: "leak" }), async (d) => {
      const out: unknown[] = [await d.call("connect", { name: "ok", def: def("ok") }), await d.call("call", { name: "ok", tool: "env" }),
        await d.call("call", { name: "ok", tool: "die" }), await d.call("call", { name: "ok", tool: "env" })];
      for (const [name, bad] of [["refuse", def("refuse")], ["nolist", def("nolist")], ["nocommand", { type: "stdio" }],
        ["nourl", { type: "http" }], ["odd", { type: "ws", url: "ws://x" }]] as const) {
        out.push(await d.call("connect", { name, def: bad }));
      }
      await d.call("closeFleet");
      return out;
    });
  });

  for (const [name, mode] of [["JSON, 404", {}], ["SSE, 400", { sse: true, dead: 400 }]] as const) {
    test(`http (${name}): handshake, call, error, a forgotten session`, async () => {
      const server = mcpServer(mode);
      const logs: string[][] = [];
      await pair(noEnv, async (d) => {
        server.reset();
        const def = { url: server.url, headers: { "X-Extra": "1" } };
        const out: unknown[] = [await d.call("connect", { name: "h", def }),
          await d.call("call", { name: "h", tool: "echo", args: { text: "hi" } }),
          await d.call("call", { name: "h", tool: "boom" }),
          await d.call("call", { name: "h", tool: "echo", args: { forget: true } }),
          await d.call("call", { name: "h", tool: "echo", args: { text: "after" } })];
        // The two list calls of a mount run together: their order in the log is not a fact.
        logs.push([...server.log].sort());
        return out;
      });
      expect(logs[1]).toEqual(logs[0]!);
    });
  }

  test("fleet: states, specs, execute, re-list, exclusions", async () => {
    const good = mcpServer({ listChanged: true });
    const locked = mcpServer({ auth: () => "Bearer never" });
    const script = stdioServer();
    const [, status, specs, first] = await pair((home) => ({ TOPICS_MCP_CONFIG_FILE: join(home, "config.json") }), async (d, home, side) => {
      good.reset();
      put(join(home, "config.json"), { mcpServers: {
        "Good one": { type: "http", url: good.url },
        pipe: { command: process.execPath, args: [script, "ok"] },
        locked: { type: "http", url: locked.url },
        "Zeta_1": { url: `${good.url.replace(/:\d+/, ":1")}`, type: "http" },
        "chrome-devtools": { command: "node" },
        heavy: { command: "npx", args: ["-y", "x"] },
        topics: { command: "node" },
      } });
      // Rust receives what `resolveInheritedMcp` answers: that file is another card's.
      const probe = side === "bun" ? d : new Driver("bun", baseEnv(home, { TOPICS_MCP_CONFIG_FILE: join(home, "config.json") }));
      const resolved = await probe.call("resolve");
      if (probe !== d) await probe.close();
      const out: unknown[] = [await d.call("status")];
      await d.call("remount", { resolved });
      const status = await d.call("status");
      // The words of a refused connection are the runtime's own.
      for (const s of status.servers) if (s.name === "Zeta_1") s.reason = Boolean(s.reason);
      out.push(status, await d.call("specs"));
      for (const [tool, input] of [["mcp__Good_one__echo", { text: "x" }], ["mcp__Good_one__echo", { fail: true }], ["mcp__Good_one__boom", {}],
        ["mcp__Good_one__mounted", {}], ["mcp__Good_one__mount", {}], ["mcp__Good_one__mounted", { text: "now" }], ["mcp__nope__x", {}]] as const) {
        out.push(await d.call("execute", { tool, input }));
      }
      out.push((await d.call("specs")).map((s: any) => s.name));
      await d.call("closeFleet");
      out.push(await d.call("specs"));
      return out;
    }) as any[];
    expect(status.servers.map((s: any) => [s.name, s.state])).toEqual([["chrome-devtools", "excluded"], ["Good one", "ready"],
      ["heavy", "excluded"], ["locked", "needs-auth"], ["pipe", "ready"], ["Zeta_1", "failed"]]);
    expect(specs.map((s: any) => s.name)).toContain("mcp__Good_one__echo");
    expect(first).toEqual({ content: "echo: x", isError: false, said: [] });
  });

  // @covers CHAT-TOOL-20
  test("fleet: what a server says of a call while it runs, on both transports", async () => {
    const live = mcpServer({ sse: true });
    const script = stdioServer();
    const [out] = await pair((home) => ({ TOPICS_MCP_CONFIG_FILE: join(home, "config.json") }), async (d, home, side) => {
      live.reset();
      put(join(home, "config.json"), { mcpServers: { live: { type: "http", url: live.url }, pipe: { command: process.execPath, args: [script, "ok"] } } });
      const probe = side === "bun" ? d : new Driver("bun", baseEnv(home, { TOPICS_MCP_CONFIG_FILE: join(home, "config.json") }));
      const resolved = await probe.call("resolve");
      if (probe !== d) await probe.close();
      await d.call("remount", { resolved });
      const answers = [await d.call("execute", { tool: "mcp__pipe__env" }), await d.call("execute", { tool: "mcp__live__echo", input: { text: "x" } })];
      await d.call("closeFleet");
      return answers;
    }) as any[];
    expect(out[0].said).toEqual(["Reading (1/3)", "50%", "7"]);
    expect(out[1].said).toEqual(["page one"]);
  }, 30_000);
});

// ---- MCP sign-in -----------------------------------------------------------

function authorizationServer() {
  const seen: unknown[] = [];
  let refuse = false;
  let n = 0;
  let origin = "";
  const { url } = serve(async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/mcp") {
      return new Response("", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/meta", scope="read write"` } });
    }
    if (path === "/meta") return Response.json({ authorization_servers: [`${origin}/as`], scopes_supported: ["ignored"] });
    if (path === "/.well-known/openid-configuration/as") {
      return Response.json({ issuer: `${origin}/as`, authorization_endpoint: `${origin}/authorize?tenant=1&state=old`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register` });
    }
    if (path === "/register") {
      const body = (await req.text()).replace(/127\.0\.0\.1:\d+\/callback/, "CALLBACK");
      seen.push(["register", body]);
      return Response.json({ client_id: "client-1" });
    }
    if (path === "/token") {
      const form = new URLSearchParams(await req.text());
      const redirect = form.get("redirect_uri");
      if (redirect) form.set("redirect_uri", "CALLBACK");
      if (form.has("code_verifier")) form.set("code_verifier", String(form.get("code_verifier")!.length));
      seen.push(["token", form.toString(), req.headers.get("content-type")?.split(";")[0]]);
      if (refuse) return Response.json({ error: "invalid_grant" }, { status: 400 });
      n++;
      return Response.json({ access_token: `at-${n}`, ...(n < 3 ? { refresh_token: `rt-${n}` } : {}), expires_in: 30 });
    }
    return new Response("no", { status: 404 });
  });
  origin = url;
  return { url: `${url}/mcp`, seen, reset: () => { seen.length = 0; refuse = false; n = 0; }, refuse: (v: boolean) => { refuse = v; } };
}

describe("MCP sign-in", () => {
  test("discovery, registration once, callback, store, refresh and rotation", async () => {
    const as = authorizationServer();
    const flow = await pair(noEnv, async (d, home) => {
      as.reset();
      const resolved = { servers: { remote: { url: as.url }, second: { url: as.url }, local: { command: "x" } }, excluded: [], source: null };
      await d.call("resolved", { resolved });
      // TypeScript reads the config itself: the same servers, from a file.
      put(join(home, ".claude.json"), { mcpServers: resolved.servers });
      const out: unknown[] = [await d.call("header", { server: "remote" })];
      for (const server of ["local", "nope"]) out.push(await d.call("oauthStart", { server }));
      const signIn = async (server: string, tamper?: (u: URL) => void) => {
        const started = await d.call("oauthStart", { server });
        const url = new URL(started.url);
        const redirect = new URL(url.searchParams.get("redirect_uri")!);
        const shape = [...url.searchParams].map(([k, v]) => k === "state" || k === "code_challenge" ? [k, v.length]
          : k === "redirect_uri" ? [k, redirect.pathname] : [k, v.replace(/:\d+\//, ":P/")]);
        const notFound = (await fetch(new URL("/other", redirect))).status;
        redirect.searchParams.set("code", "the-code");
        redirect.searchParams.set("state", url.searchParams.get("state")!);
        tamper?.(redirect);
        const page = await fetch(redirect);
        const answer = [page.status, page.headers.get("content-type"), await page.text(), await d.call("oauthWait")];
        const after = await fetch(redirect).then(() => "open", () => "closed");
        return [url.pathname, shape, notFound, answer, after];
      };
      const store = join(home, "app", "mcp-oauth.json");
      const state = () => existsSync(store)
        ? { text: readFileSync(store, "utf8").replace(/\d{13}/g, "T").replace(/127\.0\.0\.1:\d+/g, "H"), mode: statSync(store).mode & 0o777 }
        : null;
      out.push(await signIn("remote", (u) => u.searchParams.set("state", "forged")), state());
      out.push(await signIn("remote", (u) => u.searchParams.set("error", "denied")));
      as.refuse(true);
      out.push(await signIn("remote"), state());
      as.refuse(false);
      out.push(await signIn("remote"), state());
      out.push(await signIn("second"), state());
      // 30 s of life is inside the margin: every read of the header refreshes.
      out.push(await d.call("header", { server: "remote" }), state());
      out.push(await d.call("header", { server: "remote", force: true }), state());
      as.refuse(true);
      out.push(await d.call("header", { server: "remote" }), await d.call("header", { server: "remote", force: true }), state());
      out.push([...as.seen], readdirSync(join(home, "app")));
      return out;
    }) as any[];
    const text = JSON.stringify(flow);
    for (const expected of ["You are signed in", "Sign-in did not complete", "Bearer at-", '"register"', "refresh_token=rt-1"]) {
      expect(text).toContain(expected);
    }
  }, 30_000);
});
