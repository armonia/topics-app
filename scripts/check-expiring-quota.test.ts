/**
 * The alarm on quota that renews unused (MACHINE-84), through the command itself
 * against a stand-in server: the exit code is what the watcher reads.
 *
 * @covers MACHINE-84
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOUR_MS = 3_600_000;
const home = mkdtempSync(join(tmpdir(), "expiring-quota-"));

interface Scene { renewsInHours: number; usedPct: number; state: string; freeSlots: number | null; cards: Record<string, unknown>[] }
const CARD = { id: "aaaaaaaa-1111", status: "backlog", text: "A free card", priority: 2, parentTaskId: null, stayLocal: false, blockedBy: null, labels: [], queueReason: null };
const BASE: Scene = { renewsInHours: 40, usedPct: 30, state: "ok", freeSlots: 3, cards: [CARD] };
let scene: Scene = BASE;

let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/all-boards/tasks") return Response.json({ tasks: scene.cards });
      return Response.json({
        machines: [{
          status: "online",
          cloud: {
            liveSessions: 1,
            freeSlots: scene.freeSlots,
            offReason: null,
            accounts: [{ label: "seat-a", state: scene.state, sevenDay: scene.usedPct, weekResetsAtMs: Date.now() + scene.renewsInHours * HOUR_MS }],
          },
        }],
      });
    },
  });
  writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ token: "a".repeat(64), port: server.port }));
});

afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function run(change: Partial<Scene>, ...args: string[]): Promise<{ code: number; out: string }> {
  scene = { ...BASE, ...change };
  const proc = Bun.spawn(
    ["bun", join(import.meta.dir, "check-expiring-quota.ts"), "--url", `http://127.0.0.1:${server.port}`, ...args],
    { env: { ...process.env, TOPICS_HOME: home }, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out + err };
}

describe("check-expiring-quota", () => {
  test("fails and names the account, the seats and the card when all three hold", async () => {
    const { code, out } = await run({});
    expect(code).toBe(1);
    expect(out).toContain("seat-a 70% left, renews in 40 h");
    expect(out).toContain("Free cloud seats: 3");
    expect(out).toContain("aaaaaaaa");
  });

  test.each<[string, Partial<Scene>]>([
    ["the renewal is past the window", { renewsInHours: 80 }],
    ["the week is already spent", { usedPct: 96 }],
    ["the account cannot be spent", { state: "billing" }],
    ["no seat is free", { freeSlots: 0 }],
    ["the backlog is empty", { cards: [] }],
  ])("passes when %s", async (_name, change) => {
    expect((await run(change)).code).toBe(0);
  });

  test.each<[string, Record<string, unknown>]>([
    ["a step of another card", { parentTaskId: "bbbbbbbb" }],
    ["tied to this computer", { stayLocal: true }],
    ["behind an open card", { blockedBy: { status: "todo", archived: false } }],
    ["asking a person to choose", { labels: [{ label: "decisione" }] }], // allow-italian: stored label value
    ["parked with a reason", { queueReason: { kind: "parked" } }],
    ["written around a home folder", { description: "edit ~/.config/tool" }],
  ])("a card %s is not free", async (_name, change) => {
    expect((await run({ cards: [{ ...CARD, ...change }] })).code).toBe(0);
  });

  test("a session ceiling set on top of the seats counts", async () => {
    expect((await run({}, "--cap", "1")).code).toBe(0);
    expect((await run({}, "--cap", "2")).code).toBe(1);
  });

  test("a cloud row that reports no seats is not measured, never a pass", async () => {
    expect((await run({ freeSlots: null })).code).toBe(2);
  });
});
