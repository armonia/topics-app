/**
 * The bulk listing of merged pull requests: every page once, then only what is new.
 *
 * @covers WORKTREE-09
 */
import { describe, expect, test } from "bun:test";
import { createMergedPrIndex } from "./merged-pr-index";

const row = (n: number, over: { updated?: string; merged?: string; branch?: string; headRepo?: string; base?: string } = {}) =>
  [n, over.updated ?? `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}Z`, over.merged ?? "2026-01-01T00:00:00Z", `merge${n}`,
    over.branch ?? `topics/b${n}`, `head${n}`, over.headRepo ?? "o/r", over.base ?? "main", "main"].join("\t");

function fakeGithub(pages: () => string[][]) {
  const asked: number[] = [];
  let fail = false;
  const index = createMergedPrIndex({
    repo: async () => ({ ok: true, value: "o/r" }),
    run: async (argv) => {
      const page = Number(/&page=(\d+)/.exec(argv[2]!)![1]);
      asked.push(page);
      return fail ? { code: 1, out: "", err: "rate limit" } : { code: 0, out: (pages()[page - 1] ?? []).join("\n"), err: "" };
    },
  });
  return { index, asked, failing: (v: boolean) => { fail = v; } };
}

describe("merged pull request index", () => {
  const old = Array.from({ length: 100 }, (_, i) => row(200 + i, { updated: "2026-02-01T00:00:00Z" }));
  const tail = [
    row(1, { updated: "2026-01-01T00:00:00Z", branch: "topics/twice" }),
    row(2, { updated: "2026-01-01T00:00:00Z", branch: "topics/twice" }),
    row(3, { updated: "2026-01-01T00:00:00Z", merged: "" }),
    row(4, { updated: "2026-01-01T00:00:00Z", headRepo: "fork/r" }),
    row(5, { updated: "2026-01-01T00:00:00Z", base: "other" }),
  ];

  test("reads every page, keeps merged ones of this repository, then asks only for what is new", async () => {
    let pages = [old, tail];
    const gh = fakeGithub(() => pages);
    const first = await gh.index("/repo");
    if (!first.ok) throw new Error(first.error);
    expect(gh.asked).toEqual([1, 2]);
    expect(first.value.get("topics/twice")!.map((p) => p.number)).toEqual([2, 1]);
    expect(first.value.has("topics/b3")).toBe(false);
    expect(first.value.has("topics/b4")).toBe(false);
    expect(first.value.get("topics/b5")![0]!.intoDefault).toBe(false);

    pages = [[row(900, { updated: "2026-03-01T00:00:00Z" }), ...old.slice(0, 99)], tail];
    gh.asked.length = 0;
    const second = await gh.index("/repo");
    if (!second.ok) throw new Error(second.error);
    expect(gh.asked).toEqual([1, 2]);
    expect(second.value.has("topics/b900")).toBe(true);
    expect(second.value.has("topics/b5")).toBe(true);

    // Page 1 now reaches a row older than the newest seen: page 2 is not asked again.
    pages = [[row(901, { updated: "2026-04-01T00:00:00Z" }), ...old.slice(0, 99)], tail];
    gh.asked.length = 0;
    await gh.index("/repo");
    expect(gh.asked).toEqual([1]);
  });

  test("a failed page is a failed read, not a short list", async () => {
    const gh = fakeGithub(() => [old, tail]);
    gh.failing(true);
    expect((await gh.index("/repo")).ok).toBe(false);
    gh.failing(false);
    const got = await gh.index("/repo");
    expect(got.ok && got.value.has("topics/twice")).toBe(true);
  });
});
