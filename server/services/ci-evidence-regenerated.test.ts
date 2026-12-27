/**
 * A delivery waits for the screen baselines the CI regenerates (card f6c69a57)
 * instead of closing on the red of the commit that did not have them yet.
 *
 * @covers LAYOUT-44
 */
import { describe, expect, test } from "bun:test";
import { isBaselineCommit } from "./ci-evidence-visual";
import { unmeasuredDelegatedToQueue } from "./review-checks";
import { SHA, e2eRow, fakeClock, fakePort, green, input, job, run } from "./ci-evidence.testkit";

const HEAD = "d".repeat(40);
const visual = (id: number, sha: string, conclusion: string | null) => run({
  id, head_sha: sha, path: ".github/workflows/visual.yml",
  status: conclusion ? "completed" : "in_progress", conclusion,
});
const redone = [job("screens", "failure"), job("regenerate", "success"), job("commit-baselines", "success")];

/** The first commit is red on screens; the CI's commit concludes `after` on the third read. */
function scene(after: "success" | "failure" | null, head: string | null = HEAD) {
  let headReads = 0;
  const { port, calls } = fakePort({
    runs: async (_repo, sha) => {
      if (sha === SHA) return { ok: true, value: [run(), visual(77, SHA, "failure")] };
      headReads += 1;
      return { ok: true, value: [visual(88, HEAD, headReads < 3 ? null : after)] };
    },
    jobs: async (_repo, id) => ({
      ok: true,
      value: id === 77 ? redone : id === 88 ? [job("screens", headReads < 3 ? null : after)] : green,
    }),
    baselineCommit: async () => ({ ok: true, value: head }),
  });
  return { port, calls, headReads: () => headReads };
}

describe("a delivery whose baselines the CI regenerated", () => {
  test("waits for the CI's commit, then asks for a delivery that holds it", async () => {
    const s = scene("success");
    const row = await e2eRow(input, { port: s.port, ...fakeClock() });
    expect(s.headReads()).toBe(3);
    expect(row.ok).toBe(false);
    expect(row.notMeasured).toBe(true);
    expect(row.tail).toContain("git pull --ff-only");
    expect(unmeasuredDelegatedToQueue([row], 1, "on")).toBe(false);
    expect(s.calls.rerun).toEqual([]);
  });

  test("the CI's commit never concludes: the merge queue does not take the commit without baselines", async () => {
    const row = await e2eRow(input, { port: scene(null).port, ...fakeClock() });
    expect(row.notMeasured).toBe(true);
    expect(unmeasuredDelegatedToQueue([row], 1, "on")).toBe(false);
  });

  test("still red on the CI's commit: a red delivery", async () => {
    const s = scene("failure");
    const row = await e2eRow(input, { port: s.port, ...fakeClock() });
    expect(s.headReads()).toBe(3);
    expect(row.ok).toBe(false);
    expect(row.notMeasured).toBeFalsy();
  });

  test("commit-baselines ended well but wrote nothing: red at once", async () => {
    const s = scene("success", null);
    const row = await e2eRow(input, { port: s.port, ...fakeClock() });
    expect(s.headReads()).toBe(0);
    expect(row.ok).toBe(false);
    expect(row.notMeasured).toBeFalsy();
  });

  test("only the CI's commit on top of the delivery counts", () => {
    const facts = { commit: { message: "Baseline rifatte dalla CI\n\nlist" }, parents: [{ sha: SHA }] };
    expect(isBaselineCommit(facts, SHA)).toBe(true);
    expect(isBaselineCommit(facts, HEAD)).toBe(false);
    expect(isBaselineCommit({ ...facts, commit: { message: "other" } }, SHA)).toBe(false);
  });
});
