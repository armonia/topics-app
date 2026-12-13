/**
 * The declaration of an intentional queue change (GATE-37): declared drift passes, undeclared drift stays red, and a
 * line already on main declares nothing for the next change to the same step.
 *
 * @covers GATE-37
 */
import { describe, expect, it } from "bun:test";
import { declaredByThisChange, undeclaredDrift } from "./ci-queue-changes.ts";

const DRIFT = ["merge_group: e2e matrix differs", "push: e2e matrix differs"];
const LINES = "# comment\n\nmerge_group: e2e matrix differs\n  push: e2e matrix differs  \n";

describe("declared queue changes", () => {
  it("an undeclared drift stays red", () => {
    expect(undeclaredDrift(DRIFT, "")).toEqual(DRIFT);
    expect(undeclaredDrift(DRIFT, "# merge_group: e2e matrix differs\nmerge_group: e2e")).toEqual(DRIFT);
  });

  it("a declared drift passes, line by line", () => {
    expect(undeclaredDrift(DRIFT, LINES)).toEqual([]);
    expect(undeclaredDrift(DRIFT, "push: e2e matrix differs")).toEqual(["merge_group: e2e matrix differs"]);
  });

  it("a line already on main declares nothing", () => {
    expect(undeclaredDrift(DRIFT, declaredByThisChange(LINES, LINES))).toEqual(DRIFT);
    expect(undeclaredDrift(DRIFT, declaredByThisChange(LINES, "merge_group: e2e matrix differs"))).toEqual(["merge_group: e2e matrix differs"]);
    expect(undeclaredDrift(DRIFT, declaredByThisChange(LINES, ""))).toEqual([]);
  });
});
