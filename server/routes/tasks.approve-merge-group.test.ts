/**
 * The approval asks the merge queue first: a branch that already fell there, unchanged, is refused with
 * the spec names; skipped e2e on a client change is said, never blocking. The jobs, log lines and check
 * runs are the real ones of PR #4965 (card d9569283) and of run 50617962556 (PR #4837).
 * @covers LAND-33
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { ApprovalCiPorts } from "../services/approval-merge-group";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "../services/__fixtures__", name), "utf8");

const HEAD = "1f738f22d59846a782ee72b86cbf017fd5840308";
const NEW_HEAD = "b".repeat(40);
const BRANCH = "topics/novel-fugue";
const GROUP = "gh-readonly-queue/main/pr-4965-6cf839f2aea4deb37714695b12633ebebe2cff06";

interface World {
  head: string;
  pushedAt: string;
  /** The run whose jobs the merge group holds, and how it concluded. */
  run: { id: number; conclusion: string };
  files: string[];
}

const FELL: World = {
  head: HEAD,
  pushedAt: "2026-12-21T18:51:48Z",
  run: { id: 50875652494, conclusion: "cancelled" },
  files: ["client/src/components/PaneAddMenu.tsx"],
};

function fakeGithub(world: World): ApprovalCiPorts {
  const groupRuns = [
    { id: world.run.id, html_url: `https://github.com/armonia/topics-app/actions/runs/${world.run.id}`, head_branch: GROUP, status: "completed", conclusion: world.run.conclusion, created_at: "2026-12-21T19:01:23Z" },
    // The queue's housekeeping workflow runs on the same ref and is always green.
    { id: 1, html_url: "u1", head_branch: GROUP, status: "completed", conclusion: "success", created_at: "2026-12-21T19:01:23Z" },
  ];
  const ok = (value: unknown) => ({ code: 0, out: typeof value === "string" ? value : JSON.stringify(value), err: "" });
  return {
    repo: async () => ({ ok: true, value: "armonia/topics-app" }),
    run: async (argv) => {
      if (argv[1] === "run") {
        const id = argv[argv.indexOf("--job") + 1];
        return ok(id === "157035239191" || id === "157035239204" ? fixture(`merge-group-job-${id}.txt`) : "");
      }
      const url = argv[2]!;
      if (url.includes("/pulls?")) return ok([{ number: 4965, head: { sha: world.head } }]);
      if (url.includes("/compare/")) return ok({ status: "ahead" });
      if (url.includes("head_sha=")) return ok({ workflow_runs: [{ created_at: world.pushedAt }] });
      if (url.includes("event=merge_group")) {
        const since = decodeURIComponent(/created=([^&]+)/.exec(url)![1]!).slice(2);
        return ok({ workflow_runs: groupRuns.filter((r) => r.created_at >= since) });
      }
      if (url.includes("/jobs")) return ok(fixture(`merge-group-run-${world.run.id}-jobs.json`));
      if (url.includes("/check-runs")) return ok(fixture("pr-4965-check-runs.json"));
      if (url.includes("/files")) return ok(world.files.join("\n"));
      throw new Error(`unexpected call ${argv.join(" ")}`);
    },
  };
}

async function reviewedCard(world: World, commit: string = world.head) {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  const ctx = makeCtx(db, []);
  ctx.projectStore = { get: () => ({ path: "/tmp/topics-app" }) } as unknown as typeof ctx.projectStore;
  const router = createTasksRouter(ctx, undefined, {
    integrationCollectMs: 0,
    integrationFilesBetween: async () => [],
    integrationMeasure: async (_p: string, ids: string[]) => ({ measured: ids, conflicts: [], verdict: "pass" as const, commit }),
    deliveryProbe: async () => ({ branchOnOrigin: true, commitInBranch: true, commitInMain: false }),
    approvalCiPorts: fakeGithub(world),
  } as Parameters<typeof createTasksRouter>[2]);
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "budget" }))!.json();
  svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = ?, delivery_commit = ? WHERE id = ?").run(BRANCH, commit, t.id);
  const approve = async (extra: object = {}) => (await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve", ...extra }))!;
  const thread = () => svc.get(t.id)!.comments.map((c) => c.content).join("\n");
  return { approve, thread, card: () => svc.get(t.id)!.task };
}

describe("approving a branch the merge queue already saw", () => {
  test("a group that fell on specs, branch unchanged: 409 naming them, the file and the run", async () => {
    const { approve, card } = await reviewedCard(FELL);
    const res = await approve();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("merge_group_red");
    expect(body.error).toContain("tests/e2e/browser-native-host-sync.spec.ts");
    expect(body.error).toContain("tests/e2e/browser-tab-chrome.spec.ts");
    expect(body.error).toContain("https://github.com/armonia/topics-app/actions/runs/50875652494");
    // A retry that passed in the end is not named.
    expect(body.error).not.toContain("sidebar-tab-states");
    expect(card().status).toBe("review");
    expect(card().stage).not.toBe("ci");
  });

  test("a new commit after the fall: 202", async () => {
    const { approve } = await reviewedCard({ ...FELL, head: NEW_HEAD, pushedAt: "2026-12-21T20:33:52Z", files: [] });
    expect((await approve()).status).toBe(202);
  });

  test("force is the person overriding the red", async () => {
    const { approve } = await reviewedCard(FELL);
    // A forced approval skips the CI phase, as it does over the card's own red checks.
    const res = await approve({ force: true });
    expect(res.status).toBe(200);
  });

  test("client/src with the e2e skipped: 202, the warning in the answer and on the card", async () => {
    const { approve, thread } = await reviewedCard({ ...FELL, pushedAt: "2026-12-22T04:18:33Z" });
    const res = await approve();
    expect(res.status).toBe(202);
    expect((await res.json()).approvalWarning).toContain("ha saltato gli e2e");
    expect(thread()).toContain("ha saltato gli e2e");
  });

  test("no client file: nothing to say", async () => {
    const { approve } = await reviewedCard({ ...FELL, pushedAt: "2026-12-22T04:18:33Z", files: ["server/routes/tasks.ts"] });
    const res = await approve();
    expect((await res.json()).approvalWarning).toBeUndefined();
  });

  test.each([50617962556, 50984141443])("run %d fell for the infrastructure: 202", async (id) => {
    const { approve } = await reviewedCard({ ...FELL, run: { id, conclusion: "cancelled" }, files: [] });
    expect((await approve()).status).toBe(202);
  });
});
