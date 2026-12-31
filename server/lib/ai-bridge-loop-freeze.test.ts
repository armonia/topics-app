/**
 * A SERVER WHOSE LOOP STOOD STILL KEEPS ITS SOCKET, AND ITS CLIS.
 * @covers BRIDGE-01
 *
 * Card 51fb9359 / a1320f75, measured on 25/09: under load the server's loop
 * stood still for up to 287 s. The watchdog ran first when it woke, before the
 * socket's pending bytes were read, took the silence for a dead bridge and
 * recycled a healthy socket. Its reconnect then waited behind the next stall,
 * the daemon (orphaned: its spawner long dead) counted its grace out, shut
 * down, and every CLI mid-turn went with it.
 *
 * The real pieces: the daemon (`ai-bridge.mjs`) with a dead `--parent-pid`, as
 * in production that day, and the client with shrunk watchdog timings (1 s
 * beat, 3 s pong) through the env seam production already reads at import.
 * The ratios are the production ones: the first stall outlasts the pong, the
 * second outlasts the daemon's grace (shortened to 3 s).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sock = join(tmpdir(), `ai-bridge-freeze-${process.pid}.sock`);
const store = mkdtempSync(join(tmpdir(), "ai-bridge-freeze-store-"));
process.env.TOPICS_AI_BRIDGE_SOCKET = sock;
// The client resolves its state dir from the environment, and the guard in
// data-dir.ts refuses the live one under a test. This file used to get a
// temporary DATA_DIR from whichever file ran before it in the same process, so
// it was green or red depending on how the shards were grouped (red alone, and
// red in a 4-shard grouping that put it first). It sets its own, and gives it back.
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = store;
// Shrink the production watchdog windows through the seam production already
// reads once at import (ai-bridge-client.ts): beat 1 s, pong 3 s. The stalls
// below keep the same ratios against these (stall > pong, second stall >
// daemon grace) as the old ones kept against the production 15 s / 45 s.
const previousWatchdogMs = process.env.TOPICS_AI_BRIDGE_WATCHDOG_MS;
const previousPongMs = process.env.TOPICS_AI_BRIDGE_PONG_MS;
process.env.TOPICS_AI_BRIDGE_WATCHDOG_MS = "1000";
process.env.TOPICS_AI_BRIDGE_PONG_MS = "3000";
const { AiBridgeClient } = await import("../../scripts/lib/bridge/ai-bridge-client");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The loop, held: nothing else in this process runs meanwhile. Atomics.wait
 *  holds it without burning a core (the busy loop pegged one for the whole
 *  stall and stole it from the sibling test processes). */
function stall(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const cleanup: Array<() => void> = [];
afterAll(() => {
  for (const f of cleanup.reverse()) { try { f(); } catch { /* best effort */ } }
  try { process.kill(Number(readFileSync(sock.replace(/\.sock$/, ".pid"), "utf8")), "SIGKILL"); } catch { /* gone */ }
  try { rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ }
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  if (previousWatchdogMs === undefined) delete process.env.TOPICS_AI_BRIDGE_WATCHDOG_MS;
  else process.env.TOPICS_AI_BRIDGE_WATCHDOG_MS = previousWatchdogMs;
  if (previousPongMs === undefined) delete process.env.TOPICS_AI_BRIDGE_PONG_MS;
  else process.env.TOPICS_AI_BRIDGE_PONG_MS = previousPongMs;
});

describe("the ai-bridge through a stalled server loop", () => {
  test("a loop held past the pong, then held past the daemon's grace: the socket is not recycled, the CLI lives", async () => {
    const corpse = Bun.spawn(["/usr/bin/true"], { stdout: "ignore", stderr: "ignore" });
    await corpse.exited;
    const daemon = Bun.spawn(
      [process.execPath, join(import.meta.dir, "..", "ai-bridge.mjs"), "--socket", sock, "--store-dir", store, "--parent-pid", String(corpse.pid)],
      {
        stdout: "ignore", stderr: "ignore",
        env: { ...process.env, TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "3000", TOPICS_AI_BRIDGE_MONITOR_TICK_MS: "500", TOPICS_AI_BRIDGE_REAL_CLIENT_MS: "1000" },
      },
    );
    cleanup.push(() => daemon.kill("SIGKILL"));
    for (let i = 0; i < 100 && !existsSync(sock); i++) await sleep(100);

    const client = new AiBridgeClient();
    cleanup.push(() => client.dispose());
    await client.ensureConnected();
    const { pid } = await client.spawn("topic:freeze", { cliPath: "/bin/sleep", args: ["600"], cwd: "/", env: {} });
    cleanup.push(() => process.kill(pid, "SIGKILL"));
    // Attached long enough to count as a server that came back (REAL_CLIENT_MS
    // 1 s plus a monitor tick).
    await sleep(1_500);
    const socketBefore = (client as unknown as { socket: unknown }).socket;

    // Held 5 s: longer than the 3 s the watchdog waits for a pong (and the
    // 2 s it forgives as our own stall). Then, once the timers due meanwhile
    // have run, held again past the daemon's 3 s grace: a reconnect scheduled
    // in between would still be waiting.
    await new Promise<void>((done) => setTimeout(() => {
      stall(5_000);
      setTimeout(() => { stall(4_000); done(); }, 0);
    }, 0));
    await sleep(1_000);

    const after = { sameSocket: (client as unknown as { socket: unknown }).socket === socketBefore, cliAlive: alive(pid) };
    expect(after).toEqual({ sameSocket: true, cliAlive: true });
  }, 120_000);
});

describe("our stalls are taken off the bridge's silence, not a reason to start it over", () => {
  // A beat, then 2.6 s of loop standing still, every time: each beat comes
  // late by more than the 2 s the watchdog forgives. The timings are shrunk
  // (beat 0.5 s, pong 1.5 s) in a process of its own, where they are read.
  async function run(mode: "mute" | "answers", cycles: number) {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "ai-bridge-watchdog-stall.fixture.ts"), join(tmpdir(), `ai-bridge-drip-${process.pid}-${mode}.sock`), mode, String(cycles)],
      { env: { ...process.env, TOPICS_AI_BRIDGE_WATCHDOG_MS: "500", TOPICS_AI_BRIDGE_PONG_MS: "1500" }, stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(child.stdout).text();
    await child.exited;
    return JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as { recycledAfterMs?: number; sameSocket?: boolean };
  }

  test("a daemon that never answers is recycled all the same", async () => {
    // Restarting the silence at every late beat excused it for ever: 8 beats,
    // same socket (PR #147, second review).
    const r = await run("mute", 8);
    expect(r.recycledAfterMs).toBeGreaterThan(0);
  }, 60_000);

  test("a daemon that answers keeps its socket through the same stalls", async () => {
    const r = await run("answers", 5);
    expect(r.sameSocket).toBe(true);
  }, 60_000);
});
