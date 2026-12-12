/**
 * @covers KANBAN-05
 */
import { describe, expect, test } from "bun:test";
import { releasedDeliverySafe, type ReleasedDeliveryDeps } from "./released-delivery";

const base = (over: Partial<ReleasedDeliveryDeps> = {}): ReleasedDeliveryDeps => ({
  repoPath: "/repo",
  delivery: { commit: "abc", branch: "topics/x" },
  commitIsAncestor: async () => true,
  branchIsMerged: async () => true,
  listWorktrees: async () => [{ path: "/wt", branch: "topics/x", head: "abc" }],
  dirtProbe: async () => ({ ok: true, paths: [] }),
  ...over,
});

describe("releasedDeliverySafe", () => {
  test("clean worktree left on the branch → true", async () => {
    expect(await releasedDeliverySafe(base())).toBe(true);
  });
  test("no worktree left → true", async () => {
    expect(await releasedDeliverySafe(base({ listWorktrees: async () => [] }))).toBe(true);
  });
  test("dirty paths → false", async () => {
    expect(await releasedDeliverySafe(base({ dirtProbe: async () => ({ ok: true, paths: ["a.ts"] }) }))).toBe(false);
  });
  test("probe not ok → false", async () => {
    expect(await releasedDeliverySafe(base({ dirtProbe: async () => ({ ok: false, paths: [] }) }))).toBe(false);
  });
  test("worktree list null → false", async () => {
    expect(await releasedDeliverySafe(base({ listWorktrees: async () => null }))).toBe(false);
  });
  test("commit and branch not on main → false", async () => {
    expect(await releasedDeliverySafe(base({ commitIsAncestor: async () => false, branchIsMerged: async () => false }))).toBe(false);
  });
  test("no repo path → false", async () => {
    expect(await releasedDeliverySafe(base({ repoPath: null }))).toBe(false);
  });
});
