/** @covers MACHINE-60 */
import { describe, expect, test } from "bun:test";
import { checkQueueSnapshot } from "./heavy-check-queue";

describe("heavy check queue", () => {
  test("queue weight counts waiting checks and their card peaks", () => {
    const runs = [
      { id: "a", pid: 1, name: "unit", taskId: "t1", startedAt: 0, queued: true },
      { id: "b", pid: 2, name: "lint", taskId: "t2", startedAt: 0 },
      { id: "c", pid: 3, name: "e2e", startedAt: 0, queued: true },
    ];
    expect(checkQueueSnapshot((id) => (id === "t1" ? 1.5 : null), runs)).toEqual({ waiting: 2, running: 1, waitingMemMB: 1500 });
  });
});
