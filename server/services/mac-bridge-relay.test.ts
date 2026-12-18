/**
 * OPTION B of the Mac bridge (card d93e0267): live reads through the relay,
 * end to end over a real WebSocket. The Mac connects OUT to the relay; a cloud
 * session speaks MCP to the relay with its per-card key.
 *
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeConfig, type AuditLine } from "./mac-bridge";
import { connectRelay, createRelayReader, relaySwitches, RELAY_KEY_TTL_MS } from "./mac-bridge-relay";
import { createRelayServer } from "../../deploy/mac-bridge-relay/relay";

const SECRET = "s".repeat(40);
let home: string;
let kill: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "relay-home-"));
  kill = join(home, "relay-off");
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, "bin", "x"), "echo x\n");
  writeFileSync(join(home, "bin", "big"), "y".repeat(300 * 1024));
  writeFileSync(join(home, ".ssh", "id_rsa"), "PRIVATE");
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

function setup(over: { status?: Map<string, string>; maxBytes?: number; t?: { now: number } } = {}) {
  const status = over.status ?? new Map([["card-a", "in_progress"], ["card-b", "in_progress"]]);
  const clock = over.t ?? { now: Date.UTC(2026, 11, 6, 23, 0, 0) };
  const audit: AuditLine[] = [];
  const cfg = bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home });
  const reader = createRelayReader({ cfg, now: () => clock.now, audit: (a) => audit.push(a), cardInProgress: (id) => status.get(id) === "in_progress", maxBytesPerCard: over.maxBytes });
  const relay = createRelayServer({ macSecret: SECRET, killFile: kill, env: {} });
  const mac = connectRelay({ url: relay.url.replace("http", "ws") + "/mac", secret: SECRET, reader });
  const call = async (key: string, path: string) => {
    const res = await fetch(`${relay.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { path } } }),
    });
    const json = res.headers.get("content-type")?.includes("json") ? await res.json() as { result?: { content: { text: string }[]; isError: boolean } } : null;
    return { http: res.status, text: json?.result?.content[0]?.text ?? "", isError: json?.result?.isError ?? true };
  };
  const ready = async () => { for (let i = 0; i < 100 && !relay.macConnected(); i++) await Bun.sleep(10); };
  return { reader, relay, mac, call, audit, status, clock, ready, done: () => { mac.stop(); relay.stop(); } };
}

describe("relay: live reads, read only, one card per key", () => {
  test("a live card's key reads an allowlisted file, and the read is logged", async () => {
    const s = setup();
    await s.ready();
    const r = await s.call(s.reader.issueKey("card-a"), "~/bin/x");
    expect(r).toMatchObject({ http: 200, text: "echo x\n", isError: false });
    expect(s.audit).toEqual([{ cardId: "card-a", action: "read", target: "~/bin/x", bytes: 7 }]);
    s.done();
  });

  test("the denylist wins over the relay too", async () => {
    const s = setup();
    await s.ready();
    const r = await s.call(s.reader.issueKey("card-a"), "~/.ssh/id_rsa");
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("PRIVATE");
    s.done();
  });

  test("the key dies the moment the card leaves in_progress: 401", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    s.status.set("card-a", "review");
    expect((await s.call(key, "~/bin/x")).http).toBe(401);
    s.done();
  });

  test("after 2 hours, or at the session's end if sooner, the key gets 401", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    const short = s.reader.issueKey("card-b", s.clock.now + 60_000);
    s.clock.now += 61_000;
    expect((await s.call(short, "~/bin/x")).http).toBe(401);
    expect((await s.call(key, "~/bin/x")).http).toBe(200);
    s.clock.now += RELAY_KEY_TTL_MS;
    expect((await s.call(key, "~/bin/x")).http).toBe(401);
    s.done();
  });

  test("a byte cap per card", async () => {
    const s = setup({ maxBytes: 100 * 1024 });
    await s.ready();
    const key = s.reader.issueKey("card-a");
    const first = await s.call(key, "~/bin/big");
    expect(first.text).toContain("[cut:");
    expect((await s.call(key, "~/bin/big")).text).toContain("413");
    s.done();
  });

  test("the general switch: the kill file turns the relay off, stop() turns the Mac off", async () => {
    const s = setup();
    await s.ready();
    const key = s.reader.issueKey("card-a");
    writeFileSync(kill, "");
    expect((await s.call(key, "~/bin/x")).http).toBe(503);
    rmSync(kill);
    s.mac.stop();
    expect(s.reader.answer({ id: "1", key, tool: "read_file", args: { path: "~/bin/x" } }).status).toBe(503);
    s.relay.stop();
  });

  test("the Mac must prove itself to the relay, and anything but read_file is refused", async () => {
    const s = setup();
    await s.ready();
    const bad = await fetch(`${s.relay.url}/mac`, { headers: { authorization: "Bearer wrong", upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } });
    expect(bad.status).toBe(401);
    expect(s.reader.answer({ id: "1", key: s.reader.issueKey("card-a"), tool: "write_file", args: { path: "~/bin/x" } }).status).toBe(403);
    s.done();
  });

  test("off by default: every switch is needed", () => {
    expect(relaySwitches({}).on).toBe(false);
    expect(relaySwitches({ TOPICS_MAC_BRIDGE: "1", TOPICS_MAC_BRIDGE_RELAY: "1" }).on).toBe(false);
    expect(relaySwitches({ TOPICS_MAC_BRIDGE: "1", TOPICS_MAC_BRIDGE_RELAY: "1", TOPICS_MAC_BRIDGE_RELAY_URL: "wss://r/mac", TOPICS_MAC_BRIDGE_RELAY_SECRET: SECRET }).on).toBe(true);
  });
});
