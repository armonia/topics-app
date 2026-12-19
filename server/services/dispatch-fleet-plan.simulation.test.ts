/**
 * @covers MACHINE-70 MACHINE-71 MACHINE-72 MACHINE-73
 *
 * The acceptance simulation, driven through the REAL dispatcher (its harness):
 * the Mac under its floor, a PC that reports its memory, a cloud with its seats,
 * twenty cards of different weight and priority, rounds with deliveries between.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { CLOUD, PC, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { STEAL_AFTER_MS, WORK_KIND_MB } from "./dispatch-fleet-plan";
import { OVERFLOW_SLOTS } from "./dispatch-overflow";

const RESERVE_MB = 4096;
const PC_BUDGET_MB = 3 * WORK_KIND_MB.cli;

afterEach(() => setSystemTime());

function card(h: ReturnType<typeof harness>, id: string, o: { priority?: number; heavy?: boolean; native?: boolean; peakMb?: number } = {}) {
  h.seed(id);
  h.db.run("UPDATE tasks SET priority = ?, dispatch_weight = ?, topics_routing = ? WHERE id = ?", [o.priority ?? 2, o.heavy ? "heavy" : null, o.native ? 1 : null, id]);
}

function priceOf(h: ReturnType<typeof harness>, id: string): number {
  const t = h.db.query("SELECT dispatch_weight AS w FROM tasks WHERE id = ?").get(id) as { w: string | null };
  return t.w === "heavy" ? WORK_KIND_MB.heavy : WORK_KIND_MB.cli;
}

function placed(h: ReturnType<typeof harness>, machineId: string): string[] {
  return (h.db.query("SELECT id FROM tasks WHERE machine_id = ? AND status != 'review' AND archived = 0 ORDER BY id").all(machineId) as { id: string }[]).map((r) => r.id);
}

function usedOnPc(h: ReturnType<typeof harness>): number {
  return placed(h, PC).reduce((n, id) => n + priceOf(h, id), 0);
}

describe("three machines, twenty cards, through the dispatcher", () => {
  function setup() {
    const used = { mb: 0 };
    const clock = { now: () => 0 };
    const h = harness({
      pcSlots: 20,
      pcResources: () => ({ freeMemoryMb: RESERVE_MB + PC_BUDGET_MB - used.mb, cpuBusyPercent: 10, cpuClosed: false, resourcesAtMs: clock.now() }),
    });
    clock.now = h.now;
    setSystemTime(new Date(h.now()));
    return { h, used };
  }

  it("no machine goes over its budget, a delivery frees its place within a round, no card waits with room elsewhere", async () => {
    const { h, used } = setup();
    for (let i = 0; i < 20; i++) card(h, `c${String(i).padStart(2, "0")}`, { heavy: i % 5 === 0 });
    let started = 0;
    for (let round = 0; round < 12; round++) {
      used.mb = usedOnPc(h);
      await h.tick();
      h.advance(60_000);
      setSystemTime(new Date(h.now()));
      started += placed(h, PC).length + placed(h, CLOUD).length;
      expect(usedOnPc(h)).toBeLessThanOrEqual(PC_BUDGET_MB);
      expect(placed(h, CLOUD).length).toBeLessThanOrEqual(OVERFLOW_SLOTS.cloud);
      // Two cards deliver each round: their places open for the next one.
      for (const id of [...placed(h, PC), ...placed(h, CLOUD)].slice(0, 2)) h.db.run("UPDATE tasks SET status = 'review', node_run_open = 0 WHERE id = ?", [id]);
    }
    expect(started).toBeGreaterThan(0);
    const left = h.db.query("SELECT COUNT(*) AS n FROM tasks WHERE status = 'todo' AND machine_id IS NULL").get() as { n: number };
    expect(left.n).toBe(0);
  });

  it("an urgent card queued last goes before the normal ones when places are scarce", async () => {
    const { h } = setup();
    for (let i = 0; i < 12; i++) card(h, `n${i}`, { priority: 2 });
    card(h, "urgent", { priority: 4 });
    await settleTwoRounds(h);
    expect(placed(h, CLOUD).concat(placed(h, PC))).toContain("urgent");
    const normalPlaced = placed(h, CLOUD).concat(placed(h, PC)).filter((id) => id !== "urgent").length;
    expect(normalPlaced).toBeLessThan(12);
  });

  it("a queue stuck on a full machine is stolen once STEAL_AFTER_MS has passed", async () => {
    const { h } = setup();
    for (let i = 0; i < 3; i++) { card(h, `s${i}`); h.db.run("UPDATE tasks SET machine_id = ?, overflowed_at = ? WHERE id = ?", [PC, new Date(h.now() - STEAL_AFTER_MS - 1000).toISOString(), `s${i}`]); }
    const real = h.svc.countRunningOnMachine.bind(h.svc);
    h.svc.countRunningOnMachine = (id: string, except?: string) => (id === PC ? 99 : real(id, except));
    await h.tick(); h.advance(5 * 60_000); setSystemTime(new Date(h.now())); await h.tick();
    expect(placed(h, PC).length).toBeLessThan(3);
  });
});
