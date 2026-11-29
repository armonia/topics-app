// @covers KANBAN-LAND-NODE-CHECKOUT-01
import { describe, expect, test } from "bun:test";
import { nodeDeliveryCheckoutFor } from "./tasks-router";

function fakeLease(head: { current: string }, reattached: string[]) {
  return {
    cwd: "/fake/checkout",
    head: async () => head.current,
    reattach: async (c: string) => { reattached.push(c); head.current = c; return true; },
    release: async () => {},
  };
}

describe("nodeDeliveryCheckoutFor: the router's wiring", () => {
  test("opens the checkout with the handed-in open, on the row commit, and asks isAncestor(commit, tip) in that order", async () => {
    const opened: unknown[] = [];
    const asked: unknown[][] = [];
    const reattached: string[] = [];
    const head = { current: "aaaaaaa1" };
    const make = nodeDeliveryCheckoutFor({
      resolveRef: async () => ({ repoPath: "/repo", branch: "topics/node" }),
      deliveryCommitOf: () => "aaaaaaa1",
      open: async (input) => { opened.push(input); return fakeLease(head, reattached); },
      resolveCommit: async () => "bbbbbbb2",
      isAncestor: async (...args) => { asked.push(args); return true; },
    });
    const lease = await make("t1");
    expect(opened).toEqual([{ repoPath: "/repo", commit: "aaaaaaa1", branch: "topics/node", taskId: "t1" }]);
    expect(asked).toEqual([["/repo", "aaaaaaa1", "bbbbbbb2"]]);
    expect(reattached).toEqual(["bbbbbbb2"]);
    expect(await lease!.head()).toBe("bbbbbbb2");
  });

  test("a branch tip that is not ahead of the row commit: no reattach", async () => {
    const reattached: string[] = [];
    const make = nodeDeliveryCheckoutFor({
      resolveRef: async () => ({ repoPath: "/repo", branch: "topics/node" }),
      deliveryCommitOf: () => "aaaaaaa1",
      open: async () => fakeLease({ current: "aaaaaaa1" }, reattached),
      resolveCommit: async () => "ccccccc3",
      isAncestor: async (_repo, commit, ref) => commit === "ccccccc3" && ref === "aaaaaaa1",
    });
    await make("t1");
    expect(reattached).toEqual([]);
  });

  test("no delivery ref or no delivery commit: null, nothing opened", async () => {
    let opens = 0;
    const base = { open: async () => { opens++; return null; }, resolveCommit: async () => "x", isAncestor: async () => true };
    expect(await nodeDeliveryCheckoutFor({ ...base, resolveRef: async () => null, deliveryCommitOf: () => "a" })("t")).toBeNull();
    expect(await nodeDeliveryCheckoutFor({ ...base, resolveRef: async () => ({ repoPath: "/r", branch: "b" }), deliveryCommitOf: () => undefined })("t")).toBeNull();
    expect(opens).toBe(0);
  });
});
