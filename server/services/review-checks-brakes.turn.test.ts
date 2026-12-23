/**
 * The turn between two rounds when the load holds one of them.
 *
 * 23/12/2026, card 86a333b0: it had waited out its thirty minutes of load and
 * still stood behind a round that came later and was held by the same load.
 *
 * @covers KANBAN-CHECKS-TURN-01
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { _resetReleaseSpacing, LOAD_CEILING_PER_CORE, memoryWaiter, type MemoryFloor } from "./review-checks-brakes";

const POLL_MS = 5_000;
const BUDGET_MS = 30 * 60_000;

/** A machine with room and no swap, whose load the test moves; time passes only in `run`. */
function machine() {
  let t = 1_760_000_000_000;
  const sleepers: Array<() => void> = [];
  const drain = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const state = { loadPerCore: LOAD_CEILING_PER_CORE + 1 };
  const floor: MemoryFloor = {
    held: () => ({ measurable: true, latestGB: 11, heldGB: 11, coveredMs: 120_000 }),
    swap: () => ({ sustained: false, pagesReadBackPerS: 0, debtGBPerMin: 0, swapPct: null, coveredMs: 60_000 }),
    floorGB: () => 6,
    loadPerCore: () => state.loadPerCore,
    maxWaitMs: BUDGET_MS,
    pollMs: POLL_MS,
    now: () => t,
    sleep: () => new Promise<void>((wake) => { sleepers.push(wake); }),
  };
  const run = async (ms: number) => {
    await drain();
    for (const end = t + ms; t < end;) {
      t += POLL_MS;
      for (const wake of sleepers.splice(0)) wake();
      await drain();
    }
  };
  return { floor, state, run };
}

describe("the turn of the pre-review rounds under load", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeAll(() => { warn = spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { _resetReleaseSpacing(); });
  afterAll(() => { warn.mockRestore(); });

  test("a round whose load budget is spent starts its next command, and the round the load holds keeps waiting", async () => {
    const { floor, run } = machine();
    const started: string[] = [];
    const spent = memoryWaiter(floor);
    const held = memoryWaiter(floor);

    let exit: () => void = () => {};
    void spent("gates:fast").then((done) => { started.push("spent: gates:fast"); exit = done; });
    await run(BUDGET_MS);
    expect(started).toEqual(["spent: gates:fast"]);

    // The other round starts to wait while that command runs, so it is the older waiter from here on.
    void held("gates:fast").then(() => { started.push("held: gates:fast"); });
    await run(POLL_MS);
    exit();
    void spent("check:spec-append").then(() => { started.push("spent: check:spec-append"); });
    await run(POLL_MS);
    expect(started).toEqual(["spent: gates:fast", "spent: check:spec-append"]);

    // The brake itself is untouched: the held round still waits out its own budget.
    await run(BUDGET_MS - 3 * POLL_MS);
    expect(started).toHaveLength(2);
    await run(3 * POLL_MS);
    expect(started.at(-1)).toBe("held: gates:fast");
  });

  test("when the load drops, the round that came first goes first", async () => {
    const { floor, state, run } = machine();
    const started: string[] = [];
    void memoryWaiter(floor)("first").then(() => { started.push("first"); });
    await run(POLL_MS);
    void memoryWaiter(floor)("second").then(() => { started.push("second"); });
    await run(POLL_MS);
    expect(started).toEqual([]);
    state.loadPerCore = 1;
    await run(POLL_MS);
    expect(started).toEqual(["first"]);
  });
});
