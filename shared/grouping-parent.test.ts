/**
 * @covers KANBAN-105
 */
import { describe, expect, test } from "bun:test";
import { isGroupingParent, type GroupingParentFields } from "./grouping-parent";

const untouched: Required<GroupingParentFields> = { status: "backlog", dispatch_attempts: 0, in_progress_at: null, delivered_by: null, delivered_reason: null, dispatch_state: null };
// What the parked-children rake writes when it asks: a system delivery with its own reason, and the chip.
const askedByRake = { delivered_by: "system", delivered_reason: "parked_children" };

describe("isGroupingParent", () => {
  test("an untouched backlog card with open children groups them", () => {
    expect(isGroupingParent(untouched, 2)).toBe(true);
    expect(isGroupingParent(untouched, 0)).toBe(false);
  });

  test("any trace of a turn makes it work of its own", () => {
    expect(isGroupingParent({ ...untouched, status: "todo" }, 2)).toBe(false);
    expect(isGroupingParent({ ...untouched, dispatch_attempts: 1 }, 2)).toBe(false);
    expect(isGroupingParent({ ...untouched, in_progress_at: "2026-11-01T00:00:00Z" }, 2)).toBe(false);
    expect(isGroupingParent({ ...untouched, delivered_by: "agent:claude" }, 2)).toBe(false);
    expect(isGroupingParent({ ...untouched, dispatch_state: "failed" }, 2)).toBe(false);
  });

  test("the rake's own question does not make a grouping parent work of its own", () => {
    expect(isGroupingParent({ ...untouched, ...askedByRake }, 2)).toBe(true);
    expect(isGroupingParent({ ...untouched, ...askedByRake, dispatch_state: "needs_input" }, 2)).toBe(true);
    // The same chip or delivery with another origin IS a trace of a turn.
    expect(isGroupingParent({ ...untouched, dispatch_state: "needs_input" }, 2)).toBe(false);
    expect(isGroupingParent({ ...untouched, delivered_by: "system", delivered_reason: "retries_exhausted" }, 2)).toBe(false);
    expect(isGroupingParent({ ...untouched, ...askedByRake, dispatch_state: "failed" }, 2)).toBe(false);
    expect(isGroupingParent({ ...untouched, ...askedByRake, dispatch_attempts: 1 }, 2)).toBe(false);
  });
});
