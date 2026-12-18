/**
 * @covers KANBAN-129
 */
import { describe, expect, test } from "bun:test";
import { proofDirFor } from "../../server/services/visual-proof";

describe("proofDirFor", () => {
  test("a single change in the diff is the home of the proof", () => {
    expect(proofDirFor(["openspec/changes/mine/spec.md", "client/a.tsx"], "b")).toBe("openspec/changes/mine");
  });
  test("two changes in the diff never pick another card's folder", () => {
    const dir = proofDirFor(["openspec/changes/card-live-weight/review-1.jpg", "openspec/changes/usability/spec.md"], "fugitive-silo");
    expect(dir).toBe("openspec/changes/_visual-proof-auto/fugitive-silo");
  });
  test("no change falls back to the branch folder", () => {
    expect(proofDirFor(["client/a.tsx"], "x")).toBe("openspec/changes/_visual-proof-auto/x");
  });
  test("a lone change dragged in from main is not chosen when the branch did not write it", () => {
    const dir = proofDirFor(["openspec/changes/card-live-weight/spec.md", "client/a.tsx"], "sb", ["client/a.tsx"]);
    expect(dir).toBe("openspec/changes/_visual-proof-auto/sb");
  });
});
