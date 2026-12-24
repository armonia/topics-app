/**
 * The cap pass asks the costly "is somebody working here?" question only for
 * projects over the cap (card 63b071f3).
 *
 * @covers GC-CAP-LAZY-01
 */
import { expect, test } from "bun:test";
import { capPass, type GcRow, type PassesCtx } from "./worktree-gc-passes";

const row = (id: string): GcRow => ({ id, projectId: "p", absPath: `/nowhere/${id}`, branchName: null, mode: "detached", status: "ready", createdAt: new Date(Date.UTC(2026, 10, 1)).toISOString() });

test("a project under the cap never triggers the busy question", async () => {
  let asked = 0;
  const ctx = {
    readSettings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 5 }),
    rows: () => [row("a"), row("b")],
    isOurs: () => true,
    folderPresent: () => true,
    taskOf: () => { asked++; return { taskId: null }; },
    isInFlight: () => false,
    liveInside: () => { asked++; return false; },
    busyInside: () => false,
    refreshHolders: async () => {},
    slim: async () => undefined,
    sweepOne: async () => { throw new Error("must not sweep"); },
  } as unknown as PassesCtx;
  expect(await capPass(ctx)).toBe(0);
  expect(asked).toBe(0);
});
