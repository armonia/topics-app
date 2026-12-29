/** @covers SUBAGENT-27 */
import { expect, test } from "bun:test";
import { isNodeChildRun } from "./node-child-run";

const mirror = (baseBranch: string) => ({ claudeTaskId: "node-run:1", baseBranch, dispatchWeight: "light" as const });

test("a child's first run and a follow-up's run are both a child run, another child's branch is not", () => {
  expect(isNodeChildRun(mirror("topics-child-1"))).toBe(true);
  expect(isNodeChildRun(mirror("topics-child-1-next-1700000000000"))).toBe(true);
  expect(isNodeChildRun(mirror("topics-child-12"))).toBe(false);
});
