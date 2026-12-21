/**
 * The ejection evidence reads the merge group of a removed pull request across run pages.
 * @covers LAND-23
 */
import { describe, expect, test } from "bun:test";
import { ghEjectionEvidence } from "./merge-queue-ejection";

const SHA = "a".repeat(40);
const mk = (id: number, pr: number, created: string) => ({ id, html_url: `u${id}`, head_branch: `gh-readonly-queue/main/pr-${pr}-${SHA}`, created_at: created });

describe("ghEjectionEvidence", () => {
  test("finds the group run of the PR when a busy queue pushed it to page 2", async () => {
    const seen: number[] = [];
    const run = async (argv: string[]) => {
      const url = argv[2];
      // `per_page=100` contains "page=100": match the page parameter alone.
      const page = Number(/[&?]page=(\d+)/.exec(url)?.[1] ?? 1);
      if (url.includes("/jobs")) return { code: 0, out: JSON.stringify({ jobs: [] }), err: "" };
      seen.push(page);
      const runs = page === 1
        ? Array.from({ length: 100 }, (_, i) => mk(1000 + i, 7, "2026-12-10T09:00:00Z"))
        : [mk(555, 42, "2026-12-10T08:00:00Z")];
      return { code: 0, out: JSON.stringify({ workflow_runs: runs }), err: "" };
    };
    const evidence = await ghEjectionEvidence(run)("/tmp", "o/r", 42, "2026-12-10T10:00:00Z");
    expect(evidence.ok).toBe(true);
    if (evidence.ok) expect(evidence.value.run?.id).toBe(555);
    expect(seen).toEqual([1, 2]);
  });
});
