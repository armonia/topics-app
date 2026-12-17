/**
 * HEAVY CHECKS GO TO THE REMOTE QUEUE; ONLY THE MEASURED-LIGHT ONES STAY.
 *
 * @covers MACHINE-42
 */
import { describe, it, expect } from "bun:test";
import { createHeavyCheckQueue, heavyCheckQueueConfig } from "./heavy-check-queue";
import { GATES_CI_CHECK } from "../../shared/board";

const UNIT = { name: "unit", cmd: "bun run test:unit" };
const LINT = { name: "lint", cmd: "bun run lint" };
const on = () => ({ command: "remote-run -C {cwd} -- {cmd}", lightMaxMB: 512, lightMaxMs: 60_000 });

describe("heavy check queue", () => {
  it("with no queue configured every check runs here, as before", () => {
    const q = createHeavyCheckQueue({ config: () => heavyCheckQueueConfig({}) });
    expect(q.route(UNIT, "/w").where).toBe("local");
  });

  it("an unmeasured check goes to the queue, quoted into the template", () => {
    const q = createHeavyCheckQueue({ config: on });
    const r = q.route({ name: "x", cmd: "echo 'hi'" }, "/w t");
    expect(r.where).toBe("remote");
    expect(r.cmd).toBe(`remote-run -C '/w t' -- 'echo '\\''hi'\\'''`);
  });

  it("a check measured under the light line in memory AND time stays here", () => {
    const q = createHeavyCheckQueue({ config: on });
    q.record(LINT, 300, 20_000);
    q.record(UNIT, 3_000, 200_000);
    expect(q.route(LINT, "/w").where).toBe("local");
    expect(q.route(UNIT, "/w").where).toBe("remote");
    q.record({ cmd: "slow" }, 100, 120_000);
    expect(q.route({ name: "s", cmd: "slow" }, "/w").where).toBe("remote");
  });

  it("the local burst is the peak of the checks that stay here; unknown when one is unmeasured", () => {
    const q = createHeavyCheckQueue({ config: on });
    q.record(LINT, 256, 20_000);
    // UNIT is unmeasured but goes remote: it adds nothing here.
    expect(q.localBurstGB([LINT, UNIT, GATES_CI_CHECK])).toBeCloseTo(0.25, 6);
    const off = createHeavyCheckQueue({ config: () => heavyCheckQueueConfig({}) });
    expect(off.localBurstGB([UNIT])).toBeNull();
    off.record(UNIT, 2_048, 200_000);
    expect(off.localBurstGB([UNIT])).toBeCloseTo(2, 6);
  });

  it("reads the light line from the environment, ignoring junk", () => {
    const c = heavyCheckQueueConfig({ TOPICS_HEAVY_CHECK_QUEUE: " q {cmd} ", TOPICS_LIGHT_CHECK_MAX_MB: "256", TOPICS_LIGHT_CHECK_MAX_S: "nope" });
    expect(c).toEqual({ command: "q {cmd}", lightMaxMB: 256, lightMaxMs: 60_000 });
  });
});
