/**
 * CCLI-04 - a re-adoption past the ai-bridge ack cap gets the whole turn: every attach behind the
 * store's backlog waits for its late ack (`attachWhole`) instead of failing at the cap. The scan, the
 * boot probe whose scan becomes it, the rewind of a turn still open, the rewind of a turn that ended
 * while detached, and the tail fetch of a CLI that exited while the backlog drained, during which the
 * route's watchdog still reads the turn alive. That last one (`exit-grace`) stages its wait on events instead.
 *
 * Each case runs in a child `bun test`. The caps are module constants read at import, so shrinking
 * them in this process would either do nothing (another file imported the client first) or leave a
 * 300 ms cap to every file after this one.
 *
 * @covers CCLI-04
 */
import { expect, test } from "bun:test";
import { join } from "path";
import { closeAfterTail, rewind, type BrokerCursor } from "../../server/providers/claude/broker-cursor";

const ROOT = join(import.meta.dir, "../..");

function runCase(name: string, scenario = "late-scan-past-cap"): void {
  const env: Record<string, string | undefined> = { ...process.env };
  // A fresh child: no data folder inherited from whatever ran before in this process.
  delete env.DATA_DIR;
  delete env.TOPICS_DATA_DIR;
  // `exit-grace` stages its wait on events and runs with the real deadlines.
  const caps = { ATTACH_ACK_MS: "300", MAX_ACK_MS: "300", STALL_TICK_MS: "25", STALL_FORGIVE_MS: "100" };
  for (const [key, ms] of Object.entries(caps)) {
    if (name === "exit-grace") delete env[`TOPICS_AI_BRIDGE_${key}`];
    else env[`TOPICS_AI_BRIDGE_${key}`] = ms;
  }
  env.LATE_SCAN_CASE = name;
  const run = Bun.spawnSync([process.execPath, "test", `./tests/integration/${scenario}.scenario.ts`], {
    cwd: ROOT, env, stdout: "pipe", stderr: "pipe",
  });
  const out = `${run.stdout.toString()}${run.stderr.toString()}`;
  expect(run.exitCode, out.slice(-4000)).toBe(0);
}

test("a turn still open behind a 20 MB store replay, past the cap: it arrives whole into its row", () => runCase("open"), 300_000);
test("a turn that ended while detached, rewound past the cap: it arrives whole into its row", () => runCase("completed"), 300_000);
test("a CLI that exits while the backlog drains: its tail is fetched past the cap, the row is whole", () => runCase("exit"), 300_000);
test("a CLI whose exit lands before the rewind goes out: the turn closes after the rewind, the row is whole", () => runCase("exit-first"), 300_000);
test("at boot, the probe of a session with no partial row sees its turn open behind the replay, past the cap", () => runCase("probe", "late-scan-boot"), 300_000);
test("a CLI that exits while its tail is held back: the route waits for it, the row is whole", () => runCase("exit-grace", "late-scan-boot"), 300_000);

// The scan's ack and the tail's can come in one chunk: the re-adoption then asks for its rewind a few
// microtasks after the tail landed. Closing without it, the replay reached no handler and the row kept what
// it held before the restart. Every position of that ask is tried: the window is one microtask wide.
test("a rewind asked right after the fetched tail landed is waited for before the close", async () => {
  for (let hops = 0; hops <= 10; hops++) {
    const cursor: BrokerCursor = { sessionKey: "topic:close-order", consumedOffset: 0, alive: true };
    let tailLands!: (res: { missing?: boolean }) => void;
    let rewindLands!: () => void;
    let closed = false;
    closeAfterTail(cursor, 10, () => new Promise((r) => { tailLands = r; }), () => { closed = true; });
    tailLands({});
    for (let hop = 0; hop < hops; hop++) await null;
    expect(closed, `closed ${hops} microtasks after the tail, before the rewind was asked`).toBe(false);
    const replayed = rewind(cursor, 0, () => new Promise<void>((r) => { rewindLands = r; }));
    await Bun.sleep(1);
    expect(closed, `rewind asked ${hops} microtasks after the tail, not waited for`).toBe(false);
    rewindLands();
    await replayed;
    await Bun.sleep(1);
    expect(closed).toBe(true);
  }
});
