/**
 * Room gone at the launch keeps a card off the cloud for the brake's wait, not for the hours of a stalled machine.
 * @covers KANBAN-CLOUD-PACE-01
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { CARD, CLOUD, PC, fillMachine, harness } from "./task-dispatcher-overflow.harness";

const MINUTE = 60_000;
const OTHER = "card-seconda";
const failure = (reason: string) => Object.assign(new Error("margine finito"), { reason });

/** The lane reads the wall clock for skips and their expiry: it moves with the bench's one. */
function clockOf(h: ReturnType<typeof harness>) {
  setSystemTime(new Date(h.now()));
  return async (minutes: number) => { h.advance(minutes * MINUTE); setSystemTime(new Date(h.now())); await h.tick(); };
}
/** The two rounds a held card takes to move, with the wall clock kept in step. */
async function settle(h: ReturnType<typeof harness>, pass: ReturnType<typeof clockOf>) {
  await h.tick();
  await pass(5);
}
const skipUntil = (h: ReturnType<typeof harness>) =>
  (h.db.query("SELECT overflow_skip_until AS until FROM tasks WHERE id = ?").get(CARD) as { until: string | null }).until;

afterEach(() => { setSystemTime(); });

describe("overflow: the cloud's room runs out at the launch", () => {
  it("two launches, one seat: the second starts within 40 minutes once the room is back at 30", async () => {
    let seats = 1;
    let refusedAt = 0;
    const h: ReturnType<typeof harness> = harness({
      createRunError: () => {
        if (seats > 0) { seats -= 1; return null; }
        refusedAt = h.now();
        return failure("cloud_wait");
      },
    });
    const pass = clockOf(h);
    fillMachine(h, PC, 99);
    h.seed(CARD);
    h.seed(OTHER);
    await settle(h, pass);
    for (let i = 0; i < 5; i++) await pass(1);
    expect(h.created).toHaveLength(1);
    const lost = [CARD, OTHER].find((id) => id !== h.created[0]!.originTaskId)!;
    expect(h.task(lost).overflowSkipMachines).toContain(CLOUD);
    const lostAt = refusedAt;
    while (h.created.length < 2 && h.now() < lostAt + 40 * MINUTE) {
      if (h.now() + MINUTE >= lostAt + 30 * MINUTE) seats = 1; // the room is back 30 minutes after the refusal
      await pass(1);
    }
    expect(h.created.map((c) => c.originTaskId)).toContain(lost);
  });

  it("a machine that stalled stays excluded for six hours, also after a wait for room", async () => {
    const h = harness({ createRunError: () => failure("blocked_copy") });
    const pass = clockOf(h);
    fillMachine(h, PC, 99);
    h.seed(CARD);
    await settle(h, pass);
    const left = Date.parse(skipUntil(h)!) - h.now();
    expect(left).toBeGreaterThan(5 * 60 * MINUTE);
    await pass(180);
    expect(h.task(CARD).overflowSkipMachines).toContain(CLOUD);
  });

  it("a wait for room does not cut short the exclusion of a stalled machine", async () => {
    const h = harness({ createRunError: () => failure("cloud_wait") });
    const pass = clockOf(h);
    h.seed(CARD);
    const sixHours = new Date(h.now() + 360 * MINUTE).toISOString();
    h.db.run("UPDATE tasks SET overflow_skip_machine = ?, overflow_skip_until = ? WHERE id = ?", [PC, sixHours, CARD]);
    await settle(h, pass);
    expect(skipUntil(h)).toBe(sixHours);
    expect(h.task(CARD).machineId).toBeNull();
  });
});
