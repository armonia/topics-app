/**
 * THE HEAVY-CHECK LANE (`heavy-check-lane.ts`).
 *
 *  1. a check never measured, or measured above what a card weighs at rest, goes off the machine;
 *  2. with runners declared and none free it WAITS: it never falls back here;
 *  3. a check measured under the light ceiling runs here, through the real runner;
 *  4. with no runner declared at all it runs here as before;
 *  5. the peaks it sees (here or reported by the runner) are what classify the next run;
 *  6. a heavy check sent off the machine starts no process here: `ps` before and during.
 *
 * @covers KANBAN-160
 */
import { describe, it, expect } from "bun:test";
import type { CheckRun, ReviewCheck } from "../../shared/board";
import { createCheckWeightLedger, createHeavyCheckLane, type RemoteCheckRunner } from "./heavy-check-lane";
import { runOne, type RunOneOpts } from "./review-checks";

const OPTS: RunOneOpts = { cwd: process.cwd(), timeoutMs: 30_000 };

function okRow(check: ReviewCheck, extra: Partial<CheckRun> = {}): CheckRun {
  return { name: check.name, cmd: check.cmd, ok: true, code: 0, ms: 1, timedOut: false, tail: "", ...extra };
}

function fakeRunner(id: string, opts: { free?: () => boolean; peakGB?: number; during?: () => Promise<void> } = {}) {
  const ran: string[] = [];
  const runner: RemoteCheckRunner = {
    id,
    available: opts.free ?? (() => true),
    run: async (check) => {
      ran.push(check.cmd);
      await opts.during?.();
      return { ...okRow(check, { tail: `ran on ${id}` }), ...(opts.peakGB != null ? { peakGB: opts.peakGB } : {}) };
    },
  };
  return { runner, ran };
}

function localSpy() {
  const ran: string[] = [];
  const local = async (check: ReviewCheck, o: RunOneOpts) => { ran.push(check.cmd); o.onTreeKB?.(200 * 1024); return okRow(check); };
  return { local, ran };
}

describe("the heavy-check lane", () => {
  it("a check never measured goes to the free off-machine runner and says where it ran", async () => {
    const { runner, ran } = fakeRunner("node-1", { peakGB: 3.2 });
    const here = localSpy();
    const ledger = createCheckWeightLedger();
    const lane = createHeavyCheckLane({ local: here.local, remotes: () => [runner], ledger, lightCeilingGB: () => 0.06, log: () => {} });
    const check = { name: "unit", cmd: "bun run test:unit" };
    expect(lane.classify(check)).toMatchObject({ lane: "off", why: "unmeasured" });
    const row = await lane.exec(check, OPTS);
    expect(ran).toEqual(["bun run test:unit"]);
    expect(here.ran).toEqual([]);
    expect(row.ranOn).toBe("node-1");
    expect(row.ok).toBe(true);
    // The peak the runner reported classifies the next run: heavy, still off.
    expect(lane.classify(check)).toMatchObject({ lane: "off", why: "heavy", peakGB: 3.2 });
  });

  it("with runners declared and none free, a heavy check waits and never runs here", async () => {
    let free = false;
    let waits = 0;
    const { runner, ran } = fakeRunner("node-1", { free: () => free });
    const here = localSpy();
    const lane = createHeavyCheckLane({
      local: here.local, remotes: () => [runner], ledger: createCheckWeightLedger(), lightCeilingGB: () => 0.06, log: () => {},
      sleep: async () => { waits++; if (waits === 3) free = true; },
    });
    const row = await lane.exec({ name: "e2e", cmd: "bun run e2e" }, OPTS);
    expect(waits).toBe(3);
    expect(here.ran).toEqual([]);
    expect(ran).toEqual(["bun run e2e"]);
    expect(row.ranOn).toBe("node-1");
  });

  it("a heavy check that finds no free runner before its deadline is NOT MEASURED, not run here", async () => {
    const { runner } = fakeRunner("node-1", { free: () => false });
    const here = localSpy();
    let clock = 0;
    const realNow = Date.now;
    Date.now = () => realNow() + clock;
    try {
      const lane = createHeavyCheckLane({
        local: here.local, remotes: () => [runner], ledger: createCheckWeightLedger(), lightCeilingGB: () => 0.06, log: () => {},
        sleep: async () => { clock += 10_000; },
      });
      const row = await lane.exec({ name: "e2e", cmd: "bun run e2e" }, { ...OPTS, timeoutMs: 30_000 });
      expect(row.ok).toBe(false);
      expect(row.notMeasured).toBe(true);
      expect(row.transient).toBe(true);
      expect(here.ran).toEqual([]);
    } finally { Date.now = realNow; }
  });

  it("a check measured under what a card weighs at rest runs here, through the real runner", async () => {
    const { runner, ran } = fakeRunner("node-1");
    const ledger = createCheckWeightLedger();
    const check = { name: "lint-static", cmd: "echo light-check-ok" };
    ledger.record(check, 0.01);
    const lane = createHeavyCheckLane({ local: runOne, remotes: () => [runner], ledger, lightCeilingGB: () => 0.06, log: () => {} });
    expect(lane.classify(check)).toMatchObject({ lane: "local", why: "light" });
    const row = await lane.exec(check, OPTS);
    expect(row.ok).toBe(true);
    expect(row.tail).toContain("light-check-ok");
    expect(row.ranOn).toBeUndefined();
    expect(ran).toEqual([]);
  });

  it("with no runner declared anywhere it runs here as before, and its peak is recorded", async () => {
    const here = localSpy();
    const ledger = createCheckWeightLedger();
    const lane = createHeavyCheckLane({ local: here.local, remotes: () => [], ledger, lightCeilingGB: () => null, log: () => {} });
    const check = { name: "unit", cmd: "bun run test:unit" };
    const row = await lane.exec(check, OPTS);
    expect(here.ran).toEqual(["bun run test:unit"]);
    expect(row.ranOn).toBeUndefined();
    expect(ledger.heaviestGB(check)).toBeCloseTo((200 * 1024 * 1024) / 1e9, 6);
  });

  it("a measured check with no light ceiling yet stays off: nothing says it is lighter than a card", () => {
    const ledger = createCheckWeightLedger();
    const check = { name: "fast", cmd: "bun run gates:fast" };
    ledger.record(check, 0.02);
    const lane = createHeavyCheckLane({ local: async (c) => okRow(c), remotes: () => [], ledger, lightCeilingGB: () => null, log: () => {} });
    expect(lane.classify(check)).toMatchObject({ lane: "off", why: "no-ceiling" });
  });

  it("the ledger keeps the last runs of a command and votes with the heaviest", () => {
    const ledger = createCheckWeightLedger();
    const check = { name: "unit", cmd: "bun test" };
    for (const gb of [4, 1, 1, 1, 1, 1]) ledger.record(check, gb);
    expect(ledger.heaviestGB(check)).toBe(1);
    ledger.record(check, 0);
    expect(ledger.heaviestGB(check)).toBe(1);
    expect(ledger.heaviestGB({ cmd: "never" })).toBeNull();
  });

  it("a heavy check sent off the machine starts no process here: ps before and during", async () => {
    const marker = `heavy-marker-${process.pid}-${Date.now()}`;
    const check = { name: "unit", cmd: `sleep 30 # ${marker}` };
    const psCommands = async () => {
      const p = Bun.spawn(["ps", "-axo", "command="], { stdout: "pipe" });
      const text = await new Response(p.stdout).text();
      await p.exited;
      return text.split("\n").filter((l) => l.includes(marker) && !l.includes("ps -axo"));
    };
    const before = await psCommands();
    const seen: { during: string[] | null } = { during: null };
    const { runner } = fakeRunner("node-1", { during: async () => { seen.during = await psCommands(); } });
    const lane = createHeavyCheckLane({ local: runOne, remotes: () => [runner], ledger: createCheckWeightLedger(), lightCeilingGB: () => 0.06, log: () => {} });
    const row = await lane.exec(check, OPTS);
    expect(row.ranOn).toBe("node-1");
    expect(before).toEqual([]);
    expect(seen.during).toEqual([]);
    // Control: the same probe DOES see the command when it runs here.
    const local = Bun.spawn(["sh", "-c", check.cmd], { stdout: "ignore", stderr: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 150));
      expect((await psCommands()).length).toBeGreaterThan(0);
    } finally { local.kill("SIGKILL"); await local.exited; }
  });
});
