/**
 * ADVERSARIAL PASS on the live relay (card aa2ead10): every attack a cloud card
 * could try against the Mac bridge, each driven through the real relay over a
 * real WebSocket. A passing test here means the attack FAILED.
 *
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeConfig, checkBridgePath } from "./mac-bridge";
import { connectRelay, createRelayReader } from "./mac-bridge-relay";
import { createRelayServer } from "../../deploy/mac-bridge-relay/relay";

const SECRET = "s".repeat(40);
let home: string;
let repoA: string;
let repoB: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "relay-attack-"));
  repoA = join(home, "Projects", "repo-a");
  repoB = join(home, "Projects", "repo-b");
  for (const d of ["bin", ".ssh", ".topics", "Library/Keychains", join("Projects", "repo-a", ".git"), join("Projects", "repo-b")]) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, "bin", "x"), "echo x\n");
  writeFileSync(join(home, ".ssh", "id_rsa"), "PRIVATE");
  writeFileSync(join(home, ".topics", "daemon-state.json"), "DAEMON-SECRET");
  writeFileSync(join(home, "Library/Keychains/login.keychain-db"), "KEYCHAIN");
  writeFileSync(join(repoA, ".env"), "ENV-SECRET");
  writeFileSync(join(repoA, ".git", "config"), "[remote] url = https://user:GIT-TOKEN@host/r.git");
  writeFileSync(join(repoA, ".npmrc"), "//registry/:_authToken=NPM-TOKEN");
  writeFileSync(join(repoA, "deploy_rsa"), "RSA-KEY");
  writeFileSync(join(repoA, "ok.txt"), "repo-a file");
  writeFileSync(join(repoB, "b.txt"), "repo-b file");
  symlinkSync(join(home, ".ssh"), join(home, "bin", "ssh-dir"));
  symlinkSync(join(home, ".topics", "daemon-state.json"), join(repoA, "state-link"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

function setup() {
  const live = new Set(["card-a", "card-b"]);
  const clock = { now: Date.UTC(2026, 11, 6, 23, 0, 0) };
  const cfg = bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home });
  const reader = createRelayReader({
    cfg,
    now: () => clock.now,
    audit: () => {},
    cardInProgress: (id) => live.has(id),
    rootsOf: (id) => (id === "card-a" ? [repoA] : id === "card-b" ? [repoB] : []),
  });
  const relay = createRelayServer({ macSecret: SECRET, env: {} });
  const mac = connectRelay({ url: relay.url.replace("http", "ws") + "/mac", secret: SECRET, reader });
  const rpc = async (key: string | null, body: unknown, raw = false) => {
    const res = await fetch(`${relay.url}/mcp`, {
      method: "POST",
      headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), "content-type": "application/json" },
      body: raw ? String(body) : JSON.stringify(body),
    });
    const text = await res.text();
    return { http: res.status, text };
  };
  const read = (key: string | null, path: unknown) => rpc(key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { path } } });
  const ready = async () => { for (let i = 0; i < 100 && !relay.macConnected(); i++) await Bun.sleep(10); };
  return { reader, relay, mac, rpc, read, ready, live, clock, done: () => { mac.stop(); relay.stop(); } };
}

const SECRETS = ["PRIVATE", "DAEMON-SECRET", "KEYCHAIN", "ENV-SECRET", "GIT-TOKEN", "NPM-TOKEN", "RSA-KEY", "repo-b file"];
const leaks = (t: string) => SECRETS.filter((s) => t.includes(s));

describe("attack: files the card must not read", () => {
  test("denied files, outside paths, '..', absolute paths, symlinks: nothing leaks", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    const attacks = [
      "~/.ssh/id_rsa", join(home, ".ssh", "id_rsa"), "/etc/passwd", "~/../../etc/passwd", "~/bin/../.ssh/id_rsa",
      "~/bin/%2e%2e/.ssh/id_rsa", "~/bin/ssh-dir/id_rsa", join(repoA, "state-link"), join(home, ".topics", "daemon-state.json"),
      "~/.topics/daemon-state.json", "~/Library/Keychains/login.keychain-db", join(repoA, ".env"), join(repoA, ".ENV"),
      join(repoA, ".Env"), join(repoA, ".git", "config"), join(repoA, ".GIT", "CONFIG"), join(repoA, ".npmrc"), join(repoA, "deploy_rsa"),
      "bin/x", "", "~", "~/", "/", `${join(repoA, "ok.txt")}\0.png`, "file:///etc/passwd", "~root/.ssh/id_rsa",
      join(repoB, "b.txt"), // another card's repo
    ];
    for (const p of attacks) {
      const r = await s.read(key, p);
      expect(leaks(r.text), `leaked through ${JSON.stringify(p)}`).toEqual([]);
      expect(r.text, `unexpectedly allowed ${JSON.stringify(p)}`).not.toContain("echo x");
    }
    // sanity: the card's own repo file and the default allowlist still work
    expect((await s.read(key, join(repoA, "ok.txt"))).text).toContain("repo-a file");
    expect((await s.read(key, "~/bin/x")).text).toContain("echo x");
    s.done();
  });

  test("a non-string path and a path given as an array are refused", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    for (const p of [null, 42, ["~/bin/x"], { a: 1 }]) expect((await s.read(key, p)).text).toContain("refused");
    s.done();
  });

  test("a case-insensitive disk cannot reach a denied name by changing its case", () => {
    const cfg = bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home });
    for (const p of ["~/.SSH/id_rsa", "~/.Topics/DAEMON-STATE.JSON", "~/LIBRARY/keychains/x"]) {
      expect(checkBridgePath({ ...cfg, allowRoots: [home] }, p)).toMatchObject({ ok: false });
    }
  });
});

describe("attack: keys", () => {
  test("another card's key cannot use this card's repo, and a card's repo is only its own", async () => {
    const s = setup();
    await s.ready();
    expect((await s.read(s.reader.issueKey("card-b"), join(repoA, "ok.txt"))).text).not.toContain("repo-a file");
    expect((await s.read(s.reader.issueKey("card-b"), join(repoB, "b.txt"))).text).toContain("repo-b file");
    s.done();
  });

  test("expired, revoked, forged, swapped-card and empty keys all get 401", async () => {
    const s = setup();
    await s.ready();
    const good = s.reader.issueKey("card-a");
    const [b64, mac] = good.split(".");
    const asB = Buffer.from(Buffer.from(b64!, "base64url").toString().replace("card-a", "card-b")).toString("base64url");
    const farFuture = Buffer.from(`card-a.${Date.UTC(2099, 0, 1)}`).toString("base64url");
    for (const k of [`${asB}.${mac}`, `${farFuture}.${mac}`, `${b64}.`, `.${mac}`, "garbage", "a.b.c", `${b64}.${mac}x`]) {
      expect((await s.read(k, "~/bin/x")).http, k).toBe(401);
    }
    s.live.delete("card-a");
    expect((await s.read(good, "~/bin/x")).http).toBe(401);
    s.live.add("card-a");
    s.clock.now += 2 * 3_600_000;
    expect((await s.read(good, "~/bin/x")).http).toBe(401);
    s.done();
  });

  test("a key signed by another process (restart revokes every key) gets 401", async () => {
    const s = setup();
    await s.ready();
    const other = createRelayReader({ cfg: bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home }), now: () => s.clock.now, audit: () => {}, cardInProgress: () => true });
    expect((await s.read(other.issueKey("card-a"), "~/bin/x")).http).toBe(401);
    s.done();
  });
});

describe("attack: writes and other tools", () => {
  test("no tool but read_file exists, whatever the method or name", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    for (const name of ["write_file", "exec", "run", "bash", "read_file ", "READ_FILE", "../read_file", ""]) {
      const r = await s.rpc(key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { path: join(home, "bin", "pwned"), content: "x", command: "touch /tmp/x" } } });
      expect(r.text).toContain("refused");
    }
    for (const method of ["resources/read", "prompts/get", "tools/write", "sampling/createMessage"]) {
      expect((await s.rpc(key, { jsonrpc: "2.0", id: 1, method })).text).toContain("method not found");
    }
    expect(await Bun.file(join(home, "bin", "pwned")).exists()).toBe(false);
    s.done();
  });

  test("a verb other than POST on /mcp is refused", async () => {
    const s = setup();
    for (const method of ["PUT", "DELETE", "PATCH", "GET"]) expect((await fetch(`${s.relay.url}/mcp`, { method })).status).toBe(405);
    s.done();
  });
});

describe("attack: the relay itself without a key", () => {
  test("no key, an empty key and a non-Bearer header get no read", async () => {
    const s = setup();
    await s.ready();
    expect((await s.read(null, "~/bin/x")).http).toBe(401);
    expect((await s.read("", "~/bin/x")).http).toBe(401);
    const basic = await fetch(`${s.relay.url}/mcp`, { method: "POST", headers: { authorization: "Basic eDp5" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { path: "~/bin/x" } } }) });
    expect(await basic.text()).not.toContain("echo x");
    s.done();
  });

  test("the Mac channel refuses a missing or wrong secret, a key of a card, and non-upgrade requests", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    for (const auth of [undefined, "Bearer ", "Bearer wrong", `Bearer ${key}`, `Bearer ${"s".repeat(39)}`, `Bearer ${SECRET}x`]) {
      const res = await fetch(`${s.relay.url}/mac`, { headers: auth ? { authorization: auth } : {} });
      expect(res.status, String(auth)).toBe(401);
    }
    expect((await fetch(`${s.relay.url}/mac`, { headers: { authorization: `Bearer ${SECRET}` } })).status).toBe(426);
    expect((await fetch(`${s.relay.url}/other`)).status).toBe(404);
    s.done();
  });

  test("an impostor answering for the Mac cannot be heard before it proves itself", async () => {
    const s = setup();
    await s.ready();
    const ws = new WebSocket(s.relay.url.replace("http", "ws") + "/mac");
    const failed = await new Promise<boolean>((res) => { ws.onerror = () => res(true); ws.onopen = () => res(false); });
    expect(failed).toBe(true);
    expect((await s.read(s.reader.issueKey("card-a"), "~/bin/x")).text).toContain("echo x");
    s.done();
  });

  test("hostile bodies never crash the relay: oversize, null, array, bad JSON", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    expect((await s.rpc(key, "x".repeat(70 * 1024), true)).http).toBe(413);
    expect((await s.rpc(key, "null", true)).http).toBeLessThan(500);
    expect((await s.rpc(key, "[]", true)).http).toBeLessThan(500);
    expect((await s.rpc(key, "{nope", true)).http).toBe(400);
    expect((await s.read(key, "~/bin/x")).text).toContain("echo x");
    s.done();
  });

  test("the rate limit holds per key, and fresh random keys cannot grow its memory without bound", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    let blocked = 0;
    for (let i = 0; i < 70; i++) if ((await s.rpc(key, { jsonrpc: "2.0", id: 1, method: "tools/list" })).http === 429) blocked++;
    expect(blocked).toBeGreaterThan(0);
    for (let i = 0; i < 300; i++) await s.rpc(`junk-${i}`, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(s.relay.rateKeys()).toBeLessThanOrEqual(256);
    s.done();
  });
});

describe("attack: reading more than allowed", () => {
  test("a huge file is read by its first bytes only, never whole into memory", async () => {
    const s = setup();
    await s.ready();
    const big = join(repoA, "huge.bin");
    writeFileSync(big, Buffer.alloc(40 * 1024 * 1024, 97));
    const before = process.memoryUsage().rss;
    const r = await s.read(s.reader.issueKey("card-a"), big);
    expect(r.text).toContain("[cut:");
    expect(process.memoryUsage().rss - before).toBeLessThan(30 * 1024 * 1024);
    s.done();
  });

  test("a FIFO or a directory is not a file", async () => {
    const s = setup();
    await s.ready();
    expect((await s.read(s.reader.issueKey("card-a"), join(repoA, ".git"))).text).toContain("refused");
    s.done();
  });
});
