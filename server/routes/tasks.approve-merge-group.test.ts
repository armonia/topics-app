/**
 * The approval asks the merge queue first: a branch that already fell there, unchanged, is refused with
 * the spec names; the content is compared, not the sha; skipped e2e on a client change is said, never blocking;
 * every door that lands asks the same. The jobs, log lines and check
 * runs and diffs are the real ones of PR #4965 (card d9569283) and of run 50617962556 (PR #4837).
 * @covers LAND-33
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { interceptBoardAction } from "../services/board-actions";
import { LAND_ACTION_LABEL, PUBLISH_ACTION_LABEL } from "../../shared/board";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { ApprovalCiPorts } from "../../scripts/lib/ci/approval-merge-group";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "../services/__fixtures__", name), "utf8");

/** The heads of #4965: the one the group tested, one with only scripts and tests changed, one without the preload. */
const TESTED = "2425161974ceb7457c7f6c703f8384e50db95471";
const REALIGNED = "25a81e5192704e0616d222f8269a2c8804db7f5c";
const FIXED = "1ba619e7229afaf84a029d89882215758aa0322a";
const BRANCH = "topics/novel-fugue";
const BASE = "6cf839f2aea4deb37714695b12633ebebe2cff06";
const GROUP = `gh-readonly-queue/main/pr-4965-${BASE}`;
const GROUP_HEAD = "78e93e001d".padEnd(40, "0");

interface World {
  head: string;
  /** The run whose jobs the merge group holds, and how it concluded. */
  run: { id: number; conclusion: string };
  /** What the pull request's files API lists. */
  files: string[];
}

const FELL: World = {
  head: TESTED,
  run: { id: 50875652494, conclusion: "cancelled" },
  files: ["client/src/components/Shared/PaneAddMenu.tsx"],
};

const compared = (name: string) => fixture(`pr-4965-compare-${name}.json`);

function fakeGithub(world: World): ApprovalCiPorts {
  const groupRuns = [
    { id: world.run.id, html_url: `https://github.com/armonia/topics-app/actions/runs/${world.run.id}`, head_branch: GROUP, status: "completed", head_sha: GROUP_HEAD, conclusion: world.run.conclusion, created_at: "2026-12-21T19:01:23Z" },
    // The queue's housekeeping workflow runs on the same ref and is always green.
    { id: 1, html_url: "u1", head_branch: GROUP, head_sha: GROUP_HEAD, status: "completed", conclusion: "success", created_at: "2026-12-21T19:01:23Z" },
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
      if (url.includes("/pulls?")) return ok([{ number: 4965, created_at: "2026-12-21T00:35:06Z", base: { ref: "main" }, head: { sha: world.head } }]);
      if (url.endsWith(`/compare/${BASE}...${GROUP_HEAD}`)) return ok(compared("group-78e93e001d"));
      if (url.includes("/compare/main...")) return ok(compared(`head-${world.head.slice(0, 10)}`));
      if (url.includes("/compare/")) return ok({ status: "ahead" });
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
  db.run("CREATE TABLE activity_log (id TEXT PRIMARY KEY, timestamp TEXT, category TEXT, level TEXT, title TEXT, entity_type TEXT, entity_id TEXT)");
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
  const marks = () => (db.query("SELECT title FROM activity_log WHERE category = 'landing-path' AND entity_id = ?").all(t.id) as { title: string }[]).map((m) => m.title);
  const post = async (path: string, body: object) => (await call(router, "POST", `/api/boards/pX/tasks/${t.id}/${path}`, body))!;
  return { approve, post, thread, marks, card: () => svc.get(t.id)!.task };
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

  test("a new head that only moved scripts and tests leaves the fault standing: still 409", async () => {
    const { approve, marks } = await reviewedCard({ ...FELL, head: REALIGNED });
    const res = await approve();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("tests/e2e/browser-native-host-sync.spec.ts");
    // A refused approval is no approval: it must not re-arm a removal from the queue.
    expect(marks()).not.toContain("approved");
  });

  test("a new commit that changes the broken file: 202", async () => {
    const { approve } = await reviewedCard({ ...FELL, head: FIXED, files: [] });
    expect((await approve()).status).toBe(202);
  });

  test("force overrides the refusal and still lands through the queue, marked for the re-arm", async () => {
    const { approve, card, marks } = await reviewedCard(FELL);
    const res = await approve({ force: true });
    expect(res.status).toBe(202);
    expect(card().status).toBe("review");
    expect(card().stage).toBe("ci");
    expect(marks()).toEqual(expect.arrayContaining(["approved", "approved_over_red"]));
  });

  test("client/src with the e2e skipped: 202, the warning in the answer and on the card", async () => {
    const { approve, thread } = await reviewedCard({ ...FELL, head: FIXED });
    const res = await approve();
    expect(res.status).toBe(202);
    expect((await res.json()).approvalWarning).toContain("ha saltato gli e2e");
    expect(thread()).toContain("ha saltato gli e2e");
  });

  test("no client file: nothing to say", async () => {
    const { approve } = await reviewedCard({ ...FELL, head: FIXED, files: ["server/routes/tasks.ts"] });
    const res = await approve();
    expect((await res.json()).approvalWarning).toBeUndefined();
  });

  test.each([50617962556, 50984141443])("run %d fell for the infrastructure: 202", async (id) => {
    const { approve } = await reviewedCard({ ...FELL, run: { id, conclusion: "cancelled" }, files: [] });
    expect((await approve()).status).toBe(202);
  });
});

/** Every door that lands a card without going through the approval. */
const LAND_DOORS: [string, string, object][] = [
  ["POST /land", "land", {}],
  ["the land quick reply on the review", "review", { decision: "reject", comment: LAND_ACTION_LABEL }],
  ["the publish quick reply on the review", "review", { decision: "reject", comment: PUBLISH_ACTION_LABEL }],
  ["the land quick reply in the thread", "comments", { content: LAND_ACTION_LABEL }],
];

describe.each(LAND_DOORS)("%s over a branch the merge queue already saw", (_name, path, body) => {
  test("409 naming the specs, nothing queued", async () => {
    const { post, card, marks } = await reviewedCard(FELL);
    const res = await post(path, body);
    expect(res.status).toBe(409);
    const answer = await res.json();
    expect(answer.code).toBe("merge_group_red");
    expect(answer.error).toContain("tests/e2e/browser-native-host-sync.spec.ts");
    expect(card().status).toBe("review");
    expect(marks()).toEqual([]);
  });

  test("force overrides it, marked for the re-arm", async () => {
    const { post, marks } = await reviewedCard(FELL);
    expect((await post(path, { ...body, force: true })).status).toBeLessThan(300);
    expect(marks()).toContain("approved_over_red");
  });
});

describe("the land quick reply over a red of the queue", () => {
  const forceQueued = async (checksRed: boolean) => {
    const queued: { force?: boolean }[] = [];
    await interceptBoardAction({
      svc: { get: () => ({ task: { id: "t" }, children: [] }) } as never,
      broadcast: () => {},
      enqueueLand: (_p, _t, opts) => queued.push(opts ?? {}),
      checksRedGate: (_p, _t, force) => (checksRed && force !== true ? new Response(null, { status: 409 }) : null),
      queueGate: async () => ({ response: null, warning: null, queueRedForced: true }),
      json: (answer, status) => new Response(JSON.stringify(answer), { status }),
      by: "person",
    }, { projectId: "pX", taskId: "t" }, LAND_ACTION_LABEL, { force: true });
    return queued[0]!.force;
  };

  test("force overrides the queue only: the land still asks for a CI verdict", async () => {
    expect(await forceQueued(false)).toBe(false);
  });

  test("with the card's own checks red too, force stays what it was", async () => {
    expect(await forceQueued(true)).toBe(true);
  });
});
