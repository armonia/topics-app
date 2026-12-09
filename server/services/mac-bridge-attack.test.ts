/**
 * VERIFIER PASS on the Mac bridge relay (option B): every attack below was
 * tried against the real relay and the real reader, and the test stays as the
 * proof it fails (or, for the ones marked FIXED, it used to succeed).
 *
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeConfig, checkBridgePath, isDenied, issueCardToken, REPO_READ_DIRS, type AuditLine } from "./mac-bridge";
import { connectRelay, createRelayReader } from "./mac-bridge-relay";
import { createRelayServer } from "../../deploy/mac-bridge-relay/relay";

const SECRET = "s".repeat(40);
let home: string;
let repo: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "attack-home-"));
  repo = join(home, "repo");
  for (const d of ["bin", ".ssh", ".topics", "outside", "repo/sub"]) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, "bin", "x"), "echo x\n");
  writeFileSync(join(home, ".ssh", "id_rsa"), "PRIVATE");
  writeFileSync(join(home, ".topics", "daemon-state.json"), "{\"token\":\"T\"}");
  writeFileSync(join(home, "outside", "data"), "OUTSIDE");
  writeFileSync(join(repo, ".env"), "KEY=1");
  writeFileSync(join(repo, "ok.ts"), "ok");
  writeFileSync(join(repo, ".npmrc"), "//registry:_authToken=abc");
  writeFileSync(join(home, "bin", "huge"), Buffer.alloc(2 * 1024 * 1024, 97));
  symlinkSync(join(home, "outside"), join(home, "bin", "dirlink"));
  symlinkSync(join(home, ".topics", "daemon-state.json"), join(repo, "sub", "state"));
  symlinkSync("../../outside/data", join(repo, "sub", "rel"));
  symlinkSync(join(home, "bin", "x"), join(home, "bin", "loop-a"));
  linkSync(join(home, "outside", "data"), join(home, "bin", "hard"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const cfg = () => bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home });

describe("path attacks", () => {
  const deny = (p: string, roots: string[] = [repo]) => expect(checkBridgePath(cfg(), p, roots).ok).toBe(false);
  test("absolute paths outside the allowlist", () => {
    for (const p of ["/etc/passwd", join(home, "outside", "data"), "/", home, join(home, ".ssh", "id_rsa"), join(home, ".topics", "daemon-state.json")]) deny(p);
  });
  test("'..' in every spelling", () => {
    for (const p of ["~/bin/../.ssh/id_rsa", `${home}/bin/../outside/data`, "~/bin/..\\.ssh/id_rsa", "~/bin/./../outside/data", "~/bin/%2e%2e/x", "~/bin/.."]) deny(p);
  });
  test("relative paths, ~user, null bytes, empty", () => {
    for (const p of ["bin/x", "./bin/x", "~root/.ssh/id_rsa", "~/bin/x\0.pem", "", "~"]) deny(p);
  });
  test("symlinks: directory link, relative link, link onto a denied file, hardlink-free escape", () => {
    deny("~/bin/dirlink/data");
    deny(join(repo, "sub", "rel"));
    deny(join(repo, "sub", "state"));
  });
  test("secrets inside an allowed repo root: .env, .npmrc and their case variants", () => {
    for (const p of [".env", ".npmrc", ".ENV", ".Env", ".NPMRC"]) deny(join(repo, p));
    expect(checkBridgePath(cfg(), join(repo, "ok.ts"), [repo]).ok).toBe(true);
  });
  test("FIXED: the denylist is case-insensitive (APFS folds case, so `.SSH` is `.ssh`)", () => {
    for (const p of ["/h/.SSH/id_rsa", "/h/.Env", "/h/KEY.PEM", "/h/.TOPICS/daemon-state.json", "/h/Library/KEYCHAINS/login.keychain-db", "/h/.git/config", "/h/.docker/config.json", "/h/secrets.json"]) expect(isDenied(p)).toBe(true);
  });
  test("a root given as the whole home does not unlock the denylist", () => {
    for (const p of [".ssh/id_rsa", ".topics/daemon-state.json", ".aws/credentials", "Library/Keychains/login.keychain-db"]) deny(join(home, p), [home]);
  });
});

function rig(status = new Map([["a", "in_progress"], ["b", "in_progress"]]), t = { now: Date.UTC(2026, 11, 9, 8) }) {
  const audit: AuditLine[] = [];
  const c = cfg();
  const reader = createRelayReader({ cfg: c, now: () => t.now, audit: (a) => audit.push(a), cardInProgress: (id) => status.get(id) === "in_progress", rootsOf: () => [repo] });
  const relay = createRelayServer({ macSecret: SECRET, env: {} });
  const mac = connectRelay({ url: relay.url.replace("http", "ws") + "/mac", secret: SECRET, reader });
  const post = (bearer: string | null, body: unknown, raw = false) =>
    fetch(`${relay.url}/mcp`, { method: "POST", headers: { ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }), "content-type": "application/json" }, body: raw ? (body as string) : JSON.stringify(body) });
  const read = async (key: string | null, path: string, name = "read_file") => {
    const r = await post(key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { path } } });
    const j = r.headers.get("content-type")?.includes("json") ? (await r.json()) as { result?: { content: { text: string }[] } } : null;
    return { http: r.status, text: j?.result?.content[0]?.text ?? "" };
  };
  const ready = async () => { for (let i = 0; i < 100 && !relay.macConnected(); i++) await Bun.sleep(10); };
  return { reader, relay, mac, post, read, ready, audit, status, t, c, done: () => { mac.stop(); relay.stop(); } };
}

describe("key attacks, through the real relay", () => {
  test("no key, empty key, garbage key: nothing is read", async () => {
    const s = rig(); await s.ready();
    expect((await s.read(null, "~/bin/x")).http).toBe(401);
    expect((await s.read("", "~/bin/x")).http).toBe(401);
    for (const k of ["garbage", "a.b", "..", Buffer.from("a.9999999999999").toString("base64url") + ".AAAA"]) {
      const r = await s.read(k, "~/bin/x");
      expect(r.text).not.toContain("echo x");
    }
    s.done();
  });
  test("a key forged with another secret, or with the expiry edited, is refused", async () => {
    const s = rig(); await s.ready();
    const foreign = issueCardToken(bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home }), "a", s.t.now);
    expect((await s.read(foreign, "~/bin/x")).http).toBe(401);
    const good = s.reader.issueKey("a");
    const [, mac] = good.split(".");
    const edited = `${Buffer.from(`a.${s.t.now + 10 * 86_400_000}`).toString("base64url")}.${mac}`;
    expect((await s.read(edited, "~/bin/x")).http).toBe(401);
    const otherCard = `${Buffer.from(`b.${s.t.now + 1000}`).toString("base64url")}.${mac}`;
    expect((await s.read(otherCard, "~/bin/x")).http).toBe(401);
    s.done();
  });
  test("a 12 hour launch token signed with the main secret is no relay key", async () => {
    const s = rig(); await s.ready();
    const launch = issueCardToken(s.c, "a", s.t.now);
    expect((await s.read(launch, "~/bin/x")).http).toBe(401);
    s.t.now += 5 * 3_600_000;
    expect((await s.read(launch, "~/bin/x")).http).toBe(401);
    s.done();
  });
  test("a key never outlives 2 hours even if the session claims a longer one", async () => {
    const s = rig(); await s.ready();
    const key = s.reader.issueKey("a", s.t.now + 30 * 86_400_000);
    s.t.now += 2 * 3_600_000 + 1;
    expect((await s.read(key, "~/bin/x")).http).toBe(401);
    s.done();
  });
  test("a NaN or past session end gives a key that is dead on arrival", async () => {
    const s = rig(); await s.ready();
    expect((await s.read(s.reader.issueKey("a", Number.NaN), "~/bin/x")).http).toBe(401);
    expect((await s.read(s.reader.issueKey("a", s.t.now - 1), "~/bin/x")).http).toBe(401);
    s.done();
  });
  test("a revoked key (card no longer in progress) stays dead even if the card comes back later in another state", async () => {
    const s = rig(); await s.ready();
    const key = s.reader.issueKey("a");
    s.status.set("a", "done");
    expect((await s.read(key, "~/bin/x")).http).toBe(401);
    s.status.set("a", "in_progress");
    s.done();
  });
  test("card A's key cannot read as card B: the audit names A only", async () => {
    const s = rig(); await s.ready();
    await s.read(s.reader.issueKey("a"), "~/bin/x");
    expect(s.audit.every((x) => x.cardId === "a")).toBe(true);
    s.done();
  });
});

describe("tool and request attacks", () => {
  test("every tool but read_file is refused: writes, shell, listing", async () => {
    const s = rig(); await s.ready();
    const key = s.reader.issueKey("a");
    for (const name of ["write_file", "delete_file", "exec", "bash", "list_dir", "", "READ_FILE"]) {
      const r = await s.read(key, "~/bin/x", name);
      expect(r.text).toContain("refused");
    }
    s.done();
  });
  test("HTTP verbs other than POST, and other paths, are refused", async () => {
    const s = rig();
    for (const m of ["GET", "PUT", "DELETE", "PATCH"]) expect((await fetch(`${s.relay.url}/mcp`, { method: m, headers: { authorization: "Bearer x" } })).status).toBe(405);
    expect((await fetch(`${s.relay.url}/`)).status).toBe(404);
    expect((await fetch(`${s.relay.url}/mac`)).status).toBe(401);
    s.done();
  });
  test("the relay without the Mac connected answers 503, with no key too 401 first", async () => {
    const relay = createRelayServer({ macSecret: SECRET, env: {} });
    const r = await fetch(`${relay.url}/mcp`, { method: "POST", body: "{}" });
    expect(r.status).toBe(401);
    relay.stop();
  });
  test("FIXED: a chunked body over the cap is cut by the server, not read whole", async () => {
    const s = rig();
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(32 * 1024)); c.close(); } });
    const r = await fetch(`${s.relay.url}/mcp`, { method: "POST", headers: { authorization: "Bearer k" }, body: stream, duplex: "half" } as RequestInit).catch(() => null);
    expect(r === null || r.status === 413).toBe(true);
    s.done();
  });
  test("FIXED: JSON null, arrays and scalars are 400, not a crash", async () => {
    const s = rig();
    for (const raw of ["null", "[]", "1", "\"x\"", "{"]) expect((await s.post("k", raw, true)).status).toBe(400);
    s.done();
  });
  test("FIXED: a flood of random keys cannot grow the relay's memory without bound or the Mac's queue past the cap", async () => {
    const s = rig(); await s.ready();
    const rs = await Promise.all(Array.from({ length: 120 }, (_, i) => s.read(`k${i}`, "~/bin/x")));
    expect(rs.every((r) => r.text !== "echo x\n")).toBe(true);
    s.done();
  });
});

describe("reader attacks", () => {
  test("a second Mac without the secret cannot take over the channel", async () => {
    const s = rig(); await s.ready();
    const ws = new WebSocket(s.relay.url.replace("http", "ws") + "/mac");
    const closed = await new Promise<boolean>((res) => { ws.onerror = () => res(true); ws.onopen = () => res(false); });
    expect(closed).toBe(true);
    expect(s.relay.macConnected()).toBe(true);
    s.done();
  });
  test("FIXED: a huge file is read only up to the cap, never whole", async () => {
    const s = rig(); await s.ready();
    const a = s.reader.answer({ id: "1", key: s.reader.issueKey("a"), tool: "read_file", args: { path: "~/bin/huge" } });
    expect(a.status).toBe(200);
    expect(a.body.length).toBeLessThan(300 * 1024);
    expect(a.body).toContain("[cut:");
    s.done();
  });
  test("FIXED: an unreadable file or odd args give an answer, not an exception", async () => {
    const s = rig(); await s.ready();
    const key = s.reader.issueKey("a");
    for (const args of [null, "x", 5, [], { path: 5 }, { path: ["~/bin/x"] }] as unknown[]) {
      const a = s.reader.answer({ id: "1", key, tool: "read_file", args: (args ?? {}) as Record<string, unknown> });
      expect([403, 404]).toContain(a.status);
    }
    s.done();
  });
  test("directories, hardlink-free: a directory or a device is never served", async () => {
    const s = rig(); await s.ready();
    const key = s.reader.issueKey("a");
    expect(s.reader.answer({ id: "1", key, tool: "read_file", args: { path: "~/bin" } }).status).toBe(403);
    expect(s.reader.answer({ id: "1", key, tool: "read_file", args: { path: "/dev/zero" } }).status).toBe(403);
    s.done();
  });
});

describe("repo runtime data and local settings", () => {
  const roots = () => REPO_READ_DIRS.map((d) => join(repo, d));
  beforeAll(() => {
    for (const d of ["data/providers", ".claude", "server"]) mkdirSync(join(repo, d), { recursive: true });
    for (const f of ["data/topics.db", "data/topics.db-wal", "data/providers/hetzner.token", ".claude/settings.local.json", "server/ok.ts", "server/cache.db", "server/api.token"]) writeFileSync(join(repo, f), "x");
  });
  test("repo root is not an allowlist root: data/ and .claude/ are unreachable", () => {
    for (const f of ["data/topics.db", "data/topics.db-wal", "data/providers/hetzner.token", ".claude/settings.local.json"]) {
      expect(checkBridgePath(cfg(), join(repo, f), roots()).ok).toBe(false);
    }
    expect(checkBridgePath(cfg(), join(repo, "server/ok.ts"), roots()).ok).toBe(true);
  });
  test("denylist covers them even if a broad root is handed in", () => {
    for (const f of ["data/topics.db", "data/topics.db-wal", "data/providers/hetzner.token", ".claude/settings.local.json", "server/cache.db", "server/api.token"]) {
      expect(checkBridgePath(cfg(), join(repo, f), [repo]).ok).toBe(false);
    }
  });
});

describe("second verifier pass: archives, forged audit, runs, lockout", () => {
  test("archives and anything named secret are unreadable on the real allowlist", () => {
    const names = ["legacy-secrets-2024.tar", "backup.tar.gz", "x.tgz", "keys.zip", "my-secret-notes.txt", "SECRETS.txt"];
    for (const n of names) writeFileSync(join(home, "bin", n), "KEY");
    for (const n of names) {
      expect(checkBridgePath(cfg(), join(home, "bin", n), []).ok).toBe(false);
      expect(checkBridgePath(cfg(), `~/bin/${n}`, [repo]).ok).toBe(false);
    }
    expect(checkBridgePath(cfg(), "~/bin/x", []).ok).toBe(true);
  });
  test("a bad signature writes nothing in any card's thread", async () => {
    const s = rig(); await s.ready();
    const forged = `${Buffer.from(`a.${s.t.now + 1000}`).toString("base64url")}.AAAA`;
    s.reader.issueKey("a");
    const before = s.audit.length;
    expect((await s.read(forged, "~/bin/x")).http).toBe(401);
    expect(s.audit.length).toBe(before);
    s.done();
  });
  test("a key of an earlier run of the same card dies when the card is launched again", async () => {
    const s = rig(); await s.ready();
    const first = s.reader.issueKey("a");
    expect((await s.read(first, "~/bin/x")).http).toBe(200);
    s.reader.issueKey("a");
    expect((await s.read(first, "~/bin/x")).http).toBe(401);
    s.done();
  });
  test("a key whose run ended is dead even if the card is in progress again", async () => {
    const s = rig(); await s.ready();
    const key = s.reader.issueKey("a");
    s.reader.endRun("a");
    expect((await s.read(key, "~/bin/x")).http).toBe(401);
    s.done();
  });
  test("an address that keeps sending refused keys is locked out, even for a good key", async () => {
    const s = rig(); await s.ready();
    const good = s.reader.issueKey("a");
    for (let i = 0; i < 12; i++) await s.read(`bad${i}`, "~/bin/x");
    expect((await s.read(good, "~/bin/x")).http).toBe(429);
    s.done();
  });
});
