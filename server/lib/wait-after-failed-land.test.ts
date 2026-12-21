/** @covers KANBAN-WAIT-AFTER-LAND-FAIL-01 */
import { test, expect } from "bun:test";
import { isMergeWaitAfterFailedLand } from "./wait-after-failed-land";

const failed = { author: "system", content: "⚠️ Land NON riuscito: gates:fast exit 1. Il branch del task NON è su main." };

test("a merge wait right after a failed land is refused", () => {
  expect(isMergeWaitAfterFailedLand([failed, { author: "agent", content: "fixed" }], "PR pulita, in merge queue: attendo il merge")).toBe(true);
});

test("a wait on something else, or without a failed land, is allowed", () => {
  expect(isMergeWaitAfterFailedLand([failed], "attendo la CI del nodo")).toBe(false);
  expect(isMergeWaitAfterFailedLand([{ author: "system", content: "Land ok" }], "attendo il merge")).toBe(false);
});
