/**
 * A redelivery of the identical commit on a new branch reuses the pull request
 * already measuring it, instead of opening a second draft and closing the
 * first one mid-run.
 *
 * @covers KANBAN-115
 */
import { describe, expect, test } from "bun:test";
import { UNIT_CI_CHECK } from "../../shared/board";
import { awaitCiEvidence } from "./ci-evidence";
import { cardTag } from "./ci-supersede";
import { checkJob, fakeClock, fakePort, input, run, SHA } from "./ci-evidence.testkit";

const deps = (port: ReturnType<typeof fakePort>["port"]) => {
  const clock = fakeClock();
  return { port, now: clock.now, sleep: clock.sleep, stopping: () => false, pollMs: 60_000, deadlineMs: 10 * 60_000 };
};

describe("a round that finds this sha already measured", () => {
  test("reuses the pull request: no draft opened, nothing closed, the verdict comes from that run", async () => {
    const { port, calls } = fakePort({
      branch: async () => ({ ok: true, value: "topics/round-b" }),
      openPullRequests: async () => ({
        ok: true,
        value: [{
          number: 1, url: "https://github.com/o/r/pull/1", headRefName: "topics/round-a", headRefOid: SHA,
          title: `board: topics/round-a ${cardTag(input.taskId)}`, isDraft: true,
        }],
      }),
      runs: async () => ({ ok: true, value: [run({ status: "completed", conclusion: "success" })] }),
      jobs: async () => ({ ok: true, value: [checkJob("success")] }),
    });
    let closed = 0;
    port.closePullRequest = async () => { closed += 1; return { ok: true, value: "closed" }; };
    const rows = await awaitCiEvidence({ ...input, checks: [UNIT_CI_CHECK] }, deps(port));
    expect(calls.pr).toBe(0);
    expect(closed).toBe(0);
    expect(calls.push).toEqual([]);
    expect(rows[0]!.ok).toBe(true);
    expect(rows[0]!.notMeasured).toBeFalsy();
  });

  test("without the cure a redelivery opens a second draft and closes the first one: this is what the fix stops", async () => {
    const { port, calls } = fakePort({
      branch: async () => ({ ok: true, value: "topics/round-b" }),
      // No pull request matches this sha from this port's point of view: the
      // reuse lookup finds nothing, so the old code path (push + open a draft)
      // runs, exactly like before the fix.
      openPullRequests: async () => ({ ok: true, value: [] }),
      runs: async () => ({ ok: true, value: [run({ status: "completed", conclusion: "success" })] }),
      jobs: async () => ({ ok: true, value: [checkJob("success")] }),
    });
    const rows = await awaitCiEvidence({ ...input, checks: [UNIT_CI_CHECK] }, deps(port));
    expect(calls.pr).toBe(1);
    expect(calls.push.length).toBe(1);
    expect(rows[0]!.ok).toBe(true);
  });
});
