/**
 * THE PRE-REVIEW E2E ROW READS THE TOUCHED SPECS (card 987a542f): when the full
 * e2e is deferred to the merge queue, a red `check:e2e-touched` on the
 * "e2e screens (pull request)" job still stops the delivery.
 *
 * Out of `review-checks.test.ts`, which this would push past the size rail.
 *
 * @covers KANBAN-93
 */
import { describe, expect, test } from "bun:test";
import { checksVerdict, formatChecksThreadSummary } from "./review-checks";
import { E2E_CI_CHECK } from "../../shared/board";
import { awaitCiEvidence, PR_SCREENS_JOB } from "./ci-evidence";
import { checkJob, fakeClock, fakePort, job, run, step } from "./ci-evidence.testkit";

describe("the pre-review checks read the touched specs of the pull request screens job", () => {
  const deliver = async (touched: "success" | "failure") => {
    const screens = job(PR_SCREENS_JOB, "success", {
      steps: [
        step("E2E dei file toccati (pull request, per gli scatti)", touched),
        ...(touched === "failure" ? [step("Warn on a red touched spec", "success")] : []),
      ],
    });
    const { port } = fakePort({
      runs: async () => ({ ok: true, value: [run()] }),
      jobs: async () => ({ ok: true, value: [job("changes", "success"), job("gates", "success"), checkJob("success"), job("e2e", "skipped"), screens] }),
    });
    const rows = await awaitCiEvidence(
      { cwd: "/tmp/wt", sha: "a".repeat(40), taskId: "12345678-card", checks: [E2E_CI_CHECK] },
      { port, ...fakeClock(), stopping: () => false },
    );
    return rows;
  };

  test("full e2e skipped and check:e2e-touched red: the delivery is red, not green (saltati: e2e-ci)", async () => {
    const rows = await deliver("failure");
    expect(rows[0]!.ok).toBe(false);
    expect(rows[0]!.skipped).toBeUndefined();
    expect(rows[0]!.tail).toContain(PR_SCREENS_JOB);
    expect(checksVerdict(rows, 1)).toBe("fail");
    expect(formatChecksThreadSummary(rows)).not.toContain("saltati");
  });

  test("full e2e skipped and the touched specs green: still skipped, still green", async () => {
    const rows = await deliver("success");
    expect(rows[0]!.ok).toBe(true);
    expect(rows[0]!.deferredToQueue).toBe(true);
  });
});
