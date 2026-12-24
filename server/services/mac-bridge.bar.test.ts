/**
 * THE BAR of the Mac bridge (card d93e0267) and of «cloud first»:
 *  (a) a card that names ~/bin/x goes to the cloud with the bridge on, stays here with it off;
 *  (b) the bridge refuses ~/.ssh/id_rsa, a path outside the allowlist, `..` and a symlink
 *      that leaves the allowlist;
 *  (c) a token of another card, an expired one or one of a finished run gets 401;
 *  (e) with the Mac free and the cloud free, an ordinary card starts on the cloud;
 *      a «Mac first» board keeps it here.
 * (d), the screenshot landing in the thread, is in `providers/claude-cloud/node-mac-bridge.test.ts`.
 *
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeConfig, bridgeCovers, buildPack, checkBridgePath, createBridgeActions, isPrivateHost, issueCardToken, verifyCardToken, type AuditLine } from "./mac-bridge";
import { overflowEligible } from "./dispatch-overflow";
import { CARD, CLOUD, LOCAL, PID, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";

let home: string;
const on = () => bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home });
const off = () => bridgeConfig({ env: {}, home });

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "mac-bridge-home-"));
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(join(home, "private"), { recursive: true });
  writeFileSync(join(home, "bin", "x"), "#!/bin/sh\necho x\n");
  writeFileSync(join(home, ".ssh", "id_rsa"), "PRIVATE");
  writeFileSync(join(home, "private", "notes.txt"), "private notes");
  symlinkSync(join(home, "private", "notes.txt"), join(home, "bin", "escape"));
  symlinkSync(join(home, ".ssh", "id_rsa"), join(home, "bin", "key-link"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("(a) a card naming ~/bin/x", () => {
  const card = { machineId: null, text: "Fix the script", description: "The bug is in ~/bin/x, line 2." };
  const board = { dispatchOverflow: true };

  it("is eligible with the bridge on, and not with it off", () => {
    const covers = (cfg: ReturnType<typeof on>) => ({ covers: (t: { text?: string | null; description?: string | null }) => bridgeCovers(cfg, t) });
    expect(overflowEligible(card, board, LOCAL, { home }, covers(on()))).toBe(true);
    expect(overflowEligible(card, board, LOCAL, { home }, covers(off()))).toBe(false);
    expect(overflowEligible(card, board, LOCAL, { home })).toBe(false);
  });

  it("native Mac work stays here even with the bridge on", () => {
    expect(bridgeCovers(on(), { text: "Rebuild the menu bar app in Xcode", description: "~/bin/x" })).toBe(false);
  });

  it("goes to the cloud through the dispatcher, never to the PC", async () => {
    const h = harness({ floor: false, macBridge: { covers: (t) => bridgeCovers(on(), t) } });
    h.seed(CARD);
    h.db.run("UPDATE tasks SET description = ? WHERE id = ?", [card.description, CARD]);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(CLOUD);
  });

  it("with the cloud offline it does not fall back to the PC: only the cloud has the bridge", async () => {
    const h = harness({ floor: false, cloudOnline: false, macBridge: { covers: (t) => bridgeCovers(on(), t) } });
    h.seed(CARD);
    h.db.run("UPDATE tasks SET description = ? WHERE id = ?", [card.description, CARD]);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).not.toBe("pc-windows");
  });

  it("the launch pack carries the file, with one audit line per read", () => {
    const lines: AuditLine[] = [];
    const pack = buildPack(on(), { id: "c1", ...card }, (a) => lines.push(a));
    expect(pack).toContain("echo x");
    expect(lines).toEqual([{ cardId: "c1", action: "read", target: "~/bin/x", bytes: 17 }]);
  });
});

describe("(b) what the bridge refuses", () => {
  it("~/.ssh/id_rsa, even when the allowlist would include it", () => {
    const cfg = { ...on(), allowRoots: [home] };
    expect(checkBridgePath(cfg, "~/.ssh/id_rsa")).toEqual({ ok: false, reason: "denied" });
  });
  it("a path outside the allowlist", () => {
    expect(checkBridgePath(on(), "~/private/notes.txt")).toEqual({ ok: false, reason: "outside the allowlist" });
  });
  it("'..', even when it would land back inside", () => {
    expect(checkBridgePath(on(), "~/bin/../bin/x")).toMatchObject({ ok: false });
    expect(checkBridgePath(on(), "~/bin/../private/notes.txt")).toMatchObject({ ok: false });
  });
  it("a symlink that leaves the allowlist, and one that lands on a denied file", () => {
    expect(checkBridgePath(on(), "~/bin/escape")).toEqual({ ok: false, reason: "symlink leaves the allowlist" });
    expect(checkBridgePath(on(), "~/bin/key-link")).toEqual({ ok: false, reason: "denied" });
  });
  it("lets the allowlisted file through", () => {
    expect(checkBridgePath(on(), "~/bin/x")).toMatchObject({ ok: true });
  });
  it("a refused path never reaches the pack", () => {
    const lines: AuditLine[] = [];
    const pack = buildPack(on(), { id: "c1", text: "read ~/.ssh/id_rsa and ~/bin/escape" }, (a) => lines.push(a));
    expect(pack).not.toContain("PRIVATE");
    expect(pack).not.toContain("private notes");
    expect(lines.map((l) => l.action)).toEqual(["refused", "refused"]);
  });
  it("a screenshot of this Mac or the LAN is refused", () => {
    for (const h of ["localhost", "127.0.0.1", "192.168.1.4", "10.0.0.2", "[::1]", "mac.local", "100.101.1.1"]) expect(isPrivateHost(h)).toBe(true);
    expect(isPrivateHost("example.com")).toBe(false);
  });
});

describe("(c) tokens", () => {
  const t0 = Date.UTC(2026, 11, 6, 22, 0, 0);
  it("the card's own live token passes", () => {
    const cfg = on();
    expect(verifyCardToken(cfg, issueCardToken(cfg, "card-a", t0), "card-a", t0 + 1000)).toEqual({ status: 200 });
  });
  it("another card's token gets 401", () => {
    const cfg = on();
    expect(verifyCardToken(cfg, issueCardToken(cfg, "card-b", t0), "card-a", t0)).toMatchObject({ status: 401, reason: "token of another card" });
  });
  it("an expired token gets 401", () => {
    const cfg = on();
    const token = issueCardToken(cfg, "card-a", t0);
    expect(verifyCardToken(cfg, token, "card-a", t0 + cfg.tokenTtlMs)).toMatchObject({ status: 401, reason: "token expired" });
  });
  it("a token of a finished run gets 401", () => {
    const cfg = on();
    expect(verifyCardToken(cfg, issueCardToken(cfg, "card-a", t0), "card-a", t0, () => false)).toMatchObject({ status: 401 });
  });
  it("a forged or foreign-key token gets 401", () => {
    const token = issueCardToken(on(), "card-a", t0);
    expect(verifyCardToken(on(), token, "card-a", t0)).toMatchObject({ status: 401, reason: "bad signature" });
    expect(verifyCardToken(on(), "garbage", "card-a", t0)).toMatchObject({ status: 401 });
  });
  it("the action executor answers 401 and shoots nothing", async () => {
    const cfg = on();
    let shots = 0;
    const acts = createBridgeActions({ cfg, outDir: home, audit: () => {}, now: () => t0, shoot: async () => { shots += 1; } });
    const res = await acts.handle("card-a", { action: "screenshot", token: issueCardToken(cfg, "card-b", t0), url: "https://example.com" });
    expect(res.status).toBe(401);
    expect(shots).toBe(0);
  });
});

describe("(e) cloud first", () => {
  it("Mac free, node and cloud free: an ordinary card leaves the Mac for the node (MACHINE-33)", async () => {
    const h = harness({ floor: false });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe("pc-windows");
    expect(h.turns).toEqual([]);
  });
  it("the board default is cloud first", () => {
    const h = harness({ floor: false });
    expect(h.svc.getBoardSettings(PID).dispatchPlacement).toBe("cloud_first");
  });
  it("a «Mac first» board keeps it here while the Mac is free", async () => {
    const h = harness({ floor: false });
    h.svc.updateBoardSettings(PID, { dispatchPlacement: "mac_first" });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBeNull();
  });
});

/** @covers NET-ADDR-01 */
describe("an IPv4 address inside IPv6 is that IPv4 address", () => {
  const spellings = [
    "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[0:0:0:0:0:ffff:7f00:1]", "[::FFFF:7F00:0001]",
    "[0000:0000:0000:0000:0000:ffff:127.0.0.1]", "[::ffff:a9fe:a9fe]", "[::ffff:192.168.1.1]",
  ];

  it("refuses a screenshot of loopback or the LAN in every spelling, without loading anything", async () => {
    const cfg = on();
    const shot: string[] = [];
    const actions = createBridgeActions({ cfg, outDir: join(home, "media"), audit: () => {}, shoot: async (url) => { shot.push(url); } });
    const hosts = [...spellings, "[0:0::1]", "localhost."];
    const notes: [string, string][] = [];
    // One card per host: the per-card request limit must not answer in place of the host check.
    for (const [i, host] of hosts.entries()) {
      const card = `c${i}`;
      const token = issueCardToken(cfg, card, Date.now());
      notes.push([host, (await actions.handle(card, { action: "screenshot", token, url: `https://${host}/` })).note]);
    }
    expect(notes).toEqual(hosts.map((host) => [host, "private or local host"]));
    expect(shot).toEqual([]);
  });

  it("lets public hosts through, names that start like an IPv6 range included", () => {
    for (const host of ["example.com", "fc-barcelona.example", "fdroid.org", "93.184.216.34", "[::ffff:8.8.8.8]", "[::ffff:808:808]", "[2606:4700::1111]"]) {
      expect([host, isPrivateHost(host)]).toEqual([host, false]);
    }
  });
});
