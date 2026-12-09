/** @covers RGATE-08 */
import { describe, expect, test } from "bun:test";
import { probeLiveCheckout, type ProbeGit } from "./live-checkout-probe";

const fakeGit = (gitDir: string, common: string, branch: string | null): ProbeGit => async (_d, args) =>
  args[0] === "rev-parse" && args.includes("--git-dir") ? `${gitDir}\n${common}` : branch;

describe("probeLiveCheckout", () => {
  test("main working tree on main is ok", async () => {
    expect(await probeLiveCheckout("/x", fakeGit("/x/.git", "/x/.git", "main"))).toEqual({ ok: true, branch: "main", expected: "main" });
  });
  test("main working tree on a card branch is flagged", async () => {
    const s = await probeLiveCheckout("/x", fakeGit("/x/.git", "/x/.git", "topics/some-card"));
    expect(s.ok).toBe(false);
    expect(s.branch).toBe("topics/some-card");
  });
  test("detached HEAD is flagged", async () => {
    expect((await probeLiveCheckout("/x", fakeGit("/x/.git", "/x/.git", "HEAD"))).ok).toBe(false);
  });
  test("linked worktree is never flagged", async () => {
    expect((await probeLiveCheckout("/w", fakeGit("/x/.git/worktrees/w", "/x/.git", "topics/c"))).ok).toBe(true);
  });
  test("git failure does not flag", async () => {
    expect((await probeLiveCheckout("/x", async () => null)).ok).toBe(true);
  });
});
