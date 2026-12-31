/**
 * A card whose pull request is in GitHub's merge queue, or already merged by it (18/12, cards
 * 5f72fa4e and 7a60e80e): the merge group decides, and a merge on main closes the card.
 * GitHub's answers below have the shape of `gh pr view --json state,mergedAt,mergeQueueEntry,mergeCommit,number,headRefOid`;
 * the queue events (`timelineItems`) are the GraphQL field the reader asks next to them, which `gh pr view` has no name for.
 * @covers LAND-23, LAND-31
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTaskAutoMerge, landFallout, type AutoMergeDeps } from "./task-automerge";
import { parseCardPullRequest, type CardPullRequestReader } from "./card-pull-request";
import type { EjectionEvidence } from "../../scripts/lib/ci/merge-queue-ejection";
import type { GithubJob, GithubPort } from "./ci-evidence";
import { closeCardMergedOnGithub, settleMergedPullRequests } from "./merged-pr-settle";
import { createTaskService } from "./tasks";
import { freshDb } from "./tasks-test-db";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/sidebar";
const WITH_REAL_GIT = slackMs(30_000);
const MAIN_COMMIT = "0ca07234f8c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5";

const QUEUED = `{"mergeCommit":null,"mergeQueueEntry":{"position":2,"state":"QUEUED"},"mergedAt":null,"number":4007,"state":"OPEN"}`;
const OPEN = `{"mergeCommit":null,"mergeQueueEntry":null,"mergedAt":null,"number":4007,"state":"OPEN"}`;
const MERGED = `{"mergeCommit":{"oid":"${MAIN_COMMIT}"},"mergeQueueEntry":null,"mergedAt":"2026-12-18T22:48:11Z","number":4097,"state":"MERGED","headRefOid":"abc4097"}`;
const github = (json: string): CardPullRequestReader => async () => ({ ok: true, value: parseCardPullRequest(JSON.parse(json)) });

const created: string[] = [];
afterEach(() => { for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { env: gitEnv(), cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8").trim();
function commit(cwd: string, file: string): void {
  mkdirSync(join(cwd, file, ".."), { recursive: true });
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", file);
}

/** A checkout with an origin, the card's branch pushed there, and main one commit ahead of the branch. */
function behindRepo(): { dir: string; origin: string } {
  const root = mkdtempSync(join(tmpdir(), "queue-card-"));
  created.push(root);
  const origin = join(root, "origin.git"); const dir = join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, dir);
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "Test"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]]) git(dir, "config", k, v);
  git(dir, "switch", "-q", "-c", "main");
  commit(dir, "root.txt");
  git(dir, "push", "-q", "origin", "main");
  git(dir, "switch", "-q", "-c", BRANCH);
  commit(dir, "sidebar.txt");
  git(dir, "push", "-q", "origin", BRANCH);
  git(dir, "switch", "-q", "main");
  commit(dir, "key-banner.txt");
  git(dir, "push", "-q", "origin", "main");
  return { dir, origin };
}
const landOn = (dir: string, extra: Partial<AutoMergeDeps>) =>
  createTaskAutoMerge({ resolveTaskMerge: () => ({ repoPath: dir, branch: BRANCH, defaultBranch: "main" }), ...extra });

describe("a card whose pull request GitHub's merge queue holds or merged", () => {
  test("a merged PR closes nothing while a commit of the branch is outside main, or git cannot say", async () => {
    const db = freshDb(); const svc = createTaskService(db);
    const id = svc.create({ projectId: "pX", text: "Due pezzi" }).id;
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = ? WHERE id = ?").run("topics/ruby-kingdom", id);
    const card = { id, status: "review", landingState: null, branch: "topics/ruby-kingdom", repoPath: "/nowhere", deliveryCommit: "abc4097" };
    for (const [outside, expected] of [["d".repeat(40), { merged: 0, open: 1, unknown: 0 }], [undefined, { merged: 0, open: 0, unknown: 1 }]] as const) {
      const out = await settleMergedPullRequests({
        cards: [card], outsideMain: async () => outside, readPullRequest: github(MERGED), onMerged: (c, pr) => closeCardMergedOnGithub(svc, c, pr),
      });
      expect(out).toEqual(expected);
      expect(svc.get(id)!.task.status).toBe("review");
    }
  });

  test("(1) an in-progress card with its PR MERGED into main closes as done, the main commit in its thread", async () => {
    const db = freshDb(); const svc = createTaskService(db);
    const id = svc.create({ projectId: "pX", text: "Banner della chiave" }).id;
    db.prepare("UPDATE tasks SET status = 'in_progress', dispatch_state = 'queued', landing_state = 'unlanded', delivery_branch = ? WHERE id = ?").run("topics/ruby-kingdom", id);
    const card = { id, status: "in_progress", landingState: "unlanded", branch: "topics/ruby-kingdom", repoPath: "/nowhere", deliveryCommit: "abc4097" };

    const out = await settleMergedPullRequests({
      cards: [card], outsideMain: async () => null, readPullRequest: github(MERGED), onMerged: (c, pr) => closeCardMergedOnGithub(svc, c, pr),
    });

    expect(out).toEqual({ merged: 1, open: 0, unknown: 0 });
    const after = svc.get(id)!;
    expect(after.task.status).toBe("done");
    expect(after.task.dispatchState).toBe(null);
    expect(after.task.landingState).toBe("landed");
    expect(after.comments.some((c) => c.content.includes(MAIN_COMMIT) && c.content.includes("#4097"))).toBe(true);

    // An open PR, or GitHub not answering, leaves a card exactly where it was.
    const other = svc.create({ projectId: "pX", text: "Sidebar" }).id;
    db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(other);
    const still = await settleMergedPullRequests({
      cards: [{ ...card, id: other }, { ...card, id: other }],
      outsideMain: async () => null,
      readPullRequest: (() => { let n = 0; return async (...a: Parameters<CardPullRequestReader>) => (n++ ? { ok: false as const, error: "502" } : github(QUEUED)(...a)); })(),
      onMerged: (c, pr) => closeCardMergedOnGithub(svc, c, pr),
    });
    expect(still).toEqual({ merged: 0, open: 1, unknown: 1 });
    expect(svc.get(other)!.task.status).toBe("in_progress");
  });

  test("(1b) a merged PR of an older round does not close a reopened card, and a card kept open gets no comment", async () => {
    const db = freshDb(); const svc = createTaskService(db);
    const id = svc.create({ projectId: "pX", text: "Riaperta" }).id;
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = ? WHERE id = ?").run("topics/old", id);
    const card = { id, status: "review", landingState: null, branch: "topics/old", repoPath: "/nowhere", deliveryCommit: "newhead", reopenedAt: "2026-12-19T00:00:00Z" };
    const run = (c: typeof card) => settleMergedPullRequests({ cards: [c], outsideMain: async () => null, readPullRequest: github(MERGED), onMerged: (x, pr) => closeCardMergedOnGithub(svc, x, pr) });

    // PR merged 18/12 22:48, before the reopening, with another head: not this card's work.
    expect(await run(card)).toEqual({ merged: 0, open: 1, unknown: 0 });
    expect(svc.get(id)!.task.status).toBe("review");
    expect(svc.get(id)!.comments.length).toBe(0);

    // Reopened AFTER its own PR merged (head = the delivered commit): the card went back for more work, not closed again.
    expect(await run({ ...card, deliveryCommit: "abc4097" })).toEqual({ merged: 0, open: 1, unknown: 0 });
    expect(svc.get(id)!.task.status).toBe("review");

    // Merged after the reopening: it is the work done since.
    expect(await run({ ...card, reopenedAt: "2026-12-18T20:00:00Z" })).toEqual({ merged: 1, open: 0, unknown: 0 });
    expect(svc.get(id)!.task.status).toBe("done");

    // An open step keeps the card where it is: no "closes as done" comment that would be false.
    const parent = svc.create({ projectId: "pX", text: "Con passo aperto" }).id;
    svc.create({ projectId: "pX", text: "passo", parentTaskId: parent });
    db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(parent);
    await run({ ...card, id: parent, deliveryCommit: "abc4097" });
    expect(svc.get(parent)!.task.status).toBe("review");
    expect(svc.get(parent)!.comments.some((c) => c.content.includes("si chiude come fatta"))).toBe(false);
  });

  test("(2) bringing main into the branch does not move, so does not push, a branch whose PR has a mergeQueueEntry", async () => {
    const { dir, origin } = behindRepo();
    const tip = git(dir, "rev-parse", BRANCH);

    const queued = await landOn(dir, { cardPullRequest: github(QUEUED), staticGates: async () => null }).realign("t-sidebar");
    expect(queued).toEqual({ ok: true, note: null });
    expect(git(dir, "rev-parse", BRANCH)).toBe(tip);
    expect(git(origin, "rev-parse", BRANCH)).toBe(tip);
    expect(git(dir, "log", "--format=%s", BRANCH)).not.toContain("nel ramo prima del land");

    // Control: the same branch with its PR out of the queue is realigned as before.
    const open = await landOn(dir, { cardPullRequest: github(OPEN), staticGates: async () => null }).realign("t-sidebar");
    expect(open).toMatchObject({ ok: true, commit: expect.any(String) });
    expect(git(dir, "rev-parse", BRANCH)).not.toBe(tip);
  }, WITH_REAL_GIT);

  test("a PR on another base: no merge of main into the branch, the land stops naming the base", async () => {
    const { dir, origin } = behindRepo();
    const tip = git(dir, "rev-parse", BRANCH);
    for (const state of ["OPEN", "MERGED"]) {
      const pr: CardPullRequestReader = async () => ({ ok: true, value: parseCardPullRequest({ number: 5735, state, baseRefName: "topics/rust-port", mergeCommit: state === "MERGED" ? { oid: MAIN_COMMIT } : null }, "main") });
      const res = await landOn(dir, { cardPullRequest: pr, staticGates: async () => null }).tryMerge("t-port", "Port");
      expect(res).toMatchObject({ status: "skipped", code: "pull-request-land-failed", reason: expect.stringContaining("'topics/rust-port'") });
      expect(git(dir, "rev-parse", BRANCH)).toBe(tip);
      expect(git(origin, "rev-parse", BRANCH)).toBe(tip);
      expect(git(dir, "log", "--format=%s", "main")).not.toContain("merge task");
    }
  }, WITH_REAL_GIT);

  test("(3) a land with the PR in the merge queue does not send the card to its agent for a local gates:fast red", async () => {
    const { dir } = behindRepo();
    let gateRuns = 0;
    const red = async () => { gateRuns += 1; return { kind: "red" as const, detail: "bun run gates:fast (exit 1): load 60-100, no test named" }; };

    const res = await landOn(dir, { cardPullRequest: github(QUEUED), staticGates: red }).tryMerge("t-key", "Banner della chiave");
    expect(res).toMatchObject({ status: "skipped", code: "pull-request-waiting-ci", reason: expect.stringContaining("#4007") });
    expect(gateRuns).toBe(0);
    const fall = landFallout(res.status === "skipped" ? res.code : undefined);
    expect(fall.resume).toBeUndefined();
    expect(fall.status).not.toBe("in_progress");

    // Control: out of the queue the same red still goes back to the agent.
    const bounced = await landOn(dir, { cardPullRequest: github(OPEN), staticGates: red }).tryMerge("t-key", "Banner della chiave");
    expect(bounced).toMatchObject({ status: "skipped", code: "realign-gates-red" });
    expect(landFallout(bounced.status === "skipped" ? bounced.code : undefined).resume).toBeDefined();
  }, WITH_REAL_GIT);

  test("(c2) a first red on a test the PR never touched goes back in the queue once; the second one is the card's", async () => {
    const { dir } = behindRepo();
    const tip = git(dir, "rev-parse", BRANCH);
    const ejected = (times: number) => JSON.stringify({
      mergeCommit: null, mergeQueueEntry: null, mergedAt: null, number: 4965, state: "OPEN", headRefOid: tip,
      timelineItems: { nodes: [{ __typename: "PullRequestCommit" }, ...Array.from({ length: times }, () => [
        { __typename: "AddedToMergeQueueEvent" }, { __typename: "RemovedFromMergeQueueEvent", reason: "failed_checks", createdAt: "2026-12-22T10:06:00Z" },
      ]).flat()] },
    });
    const flaky: GithubJob = { id: 9201, name: "unit (4)", status: "completed", conclusion: "failure",
      steps: [{ name: "Unit + integration tests", status: "completed", conclusion: "failure" }] };
    const enqueued: unknown[][] = [];
    const port = {
      repo: async () => ({ ok: true, value: "o/r" }),
      requeueState: async () => ({ ok: true, value: { id: "PR_4965", headRefOid: tip, mergeable: "MERGEABLE", requiredRed: [] } }),
      enqueuePullRequest: async (...args: unknown[]) => { enqueued.push(args.slice(1)); return { ok: true, value: "enqueued" }; },
    } as unknown as GithubPort;
    const board = (times: number) => landOn(dir, { cardPullRequest: github(ejected(times)), githubPort: () => port, staticGates: async () => null,
      ejection: {
        repo: async () => ({ ok: true as const, value: "o/r" }),
        evidence: async (): Promise<{ ok: true; value: EjectionEvidence }> => ({ ok: true, value: {
          run: { id: 1, html_url: "https://github.com/o/r/actions/runs/1" }, jobs: [flaky],
          log: async () => "  ✗ tests/integration/other.test.ts › a clock ceiling",
          pullRequest: async () => ({ ok: true as const, value: { touched: ["sidebar.txt"], green: true } }),
        } }),
      } });

    const first = await board(1).tryMerge("t-flaky", "Demo");
    expect(first).toMatchObject({ status: "skipped", code: "pull-request-waiting-ci", note: expect.stringContaining("other.test.ts") });
    expect(enqueued).toEqual([["PR_4965", tip]]);
    expect(await board(2).tryMerge("t-flaky", "Demo")).toMatchObject({ status: "skipped", code: "merge-queue-ejected-red" });
    expect(enqueued).toHaveLength(1);
  }, WITH_REAL_GIT);

  test("(c3) the real queue timeline of #4965, pulled and put back by hand: the board touches nothing, and the one retry is still there", async () => {
    const { dir } = behindRepo();
    const tip = git(dir, "rev-parse", BRANCH);
    // 22/12, UTC: [removed "manual", added again]. Each pair sends the pull request to the back of the queue.
    const pairs = [["10:07:28", "10:07:38"], ["10:18:02", "10:18:15"], ["10:23:55", "10:24:10"], ["10:47:47", "10:48:01"], ["11:07:01", "11:07:30"]];
    const events = pairs.flatMap(([out, back]) => [
      { __typename: "RemovedFromMergeQueueEvent", reason: "manual", createdAt: `2026-12-22T${out}Z` },
      { __typename: "AddedToMergeQueueEvent", createdAt: `2026-12-22T${back}Z` },
    ]);
    const at = (nodes: object[], queued: boolean) => JSON.stringify({
      mergeCommit: null, mergeQueueEntry: queued ? { state: "QUEUED", position: 10 } : null, mergedAt: null, number: 4965, state: "OPEN",
      headRefOid: tip, timelineItems: { nodes: [{ __typename: "PullRequestCommit" }, ...nodes] },
    });
    const calls: string[] = [];
    const port = new Proxy({}, { get: (_t, name) => async () => {
      calls.push(String(name));
      if (name === "repo") return { ok: true, value: "o/r" };
      if (name === "requeueState") return { ok: true, value: { id: "PR_4965", headRefOid: tip, mergeable: "MERGEABLE", requiredRed: [] } };
      return { ok: true, value: "enqueued" };
    } }) as GithubPort;
    const flaky: GithubJob = { id: 9201, name: "unit (4)", status: "completed", conclusion: "failure",
      steps: [{ name: "Unit + integration tests", status: "completed", conclusion: "failure" }] };
    const board = (json: string) => landOn(dir, { cardPullRequest: github(json), githubPort: () => port, staticGates: async () => null,
      ejection: {
        repo: async () => ({ ok: true as const, value: "o/r" }),
        evidence: async (): Promise<{ ok: true; value: EjectionEvidence }> => ({ ok: true, value: {
          run: { id: 1, html_url: "u" }, jobs: [flaky], log: async () => "  ✗ tests/integration/other.test.ts › a clock ceiling",
          pullRequest: async () => ({ ok: true as const, value: { touched: ["sidebar.txt"], green: true } }),
        } }),
      } });

    // Every state the board can read along the sequence: just removed, or back in the queue.
    for (let i = 1; i <= events.length; i++) {
      expect(await board(at(events.slice(0, i), i % 2 === 0)).tryMerge("t-4965", "Demo")).toMatchObject({ status: "skipped", code: "pull-request-waiting-ci" });
    }
    expect(calls).toEqual([]);

    // Manual removals do not count as failed checks: GitHub's first one after them still gets the retry.
    const failed = { __typename: "RemovedFromMergeQueueEvent", reason: "failed_checks", createdAt: "2026-12-22T11:30:00Z" };
    expect(await board(at([...events, failed], false)).tryMerge("t-4965", "Demo")).toMatchObject({ code: "pull-request-waiting-ci", note: expect.any(String) });
    expect(calls).toContain("enqueuePullRequest");
  }, WITH_REAL_GIT);

  test("(c) after an ejection from the queue the board neither realigns, pushes nor re-arms: a red of the card's own goes back to the agent with job and log", async () => {
    const { dir, origin } = behindRepo();
    const tip = git(dir, "rev-parse", BRANCH);
    const removed = (reason: string, n = 1) => Array.from({ length: n }, () => [
      { __typename: "AddedToMergeQueueEvent" }, { __typename: "RemovedFromMergeQueueEvent", reason, createdAt: "2026-12-19T00:27:40Z" },
    ]).flat();
    // The shape of #4143 at 00:27: open, out of the queue, its head the branch's tip.
    const ejected = (head: string, reason = "failed_checks", times = 1) => JSON.stringify({
      mergeCommit: null, mergeQueueEntry: null, mergedAt: null, number: 4143, state: "OPEN", headRefOid: head,
      timelineItems: { nodes: [{ __typename: "PullRequestCommit" }, ...removed(reason, times)] },
    });
    const step = (name: string, conclusion: string | null, status = "completed") => ({ name, status, conclusion });
    const demoRed: GithubJob = { id: 9101, name: "check:demo", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/1/job/9101",
      steps: [step("Set up job", "success"), step("Setup Node", "success"), step("Run bun run check:demo", "failure")] };
    // #4327 and #4218: the same reason, for a Setup Node that hung on the runner.
    const nodeHung: GithubJob = { id: 9102, name: "check", status: "completed", conclusion: "cancelled",
      steps: [step("Set up job", "success"), step("Setup Node", null, "in_progress")] };
    const evidenceOf = (jobs: GithubJob[]) => ({
      repo: async () => ({ ok: true as const, value: "o/r" }),
      evidence: async (): Promise<{ ok: true; value: EjectionEvidence }> => ({ ok: true, value: {
        run: { id: 1, html_url: "https://github.com/o/r/actions/runs/1" }, jobs,
        log: async (id: number) => (id === 9101 ? "landing demo: hero section missing\nerror: check:demo failed" : null) } }),
    });
    // Every call the board makes to GitHub through its port (enableAutoMerge, markReady, ...) lands here.
    const calls: string[] = [];
    const spy = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => { calls.push(`${String(name)}(${args.slice(1).join(", ")})`); return Promise.resolve({ ok: false, error: "spy" }); } }) as GithubPort;
    const board = (json: string, jobs: GithubJob[]) =>
      landOn(dir, { cardPullRequest: github(json), ejection: evidenceOf(jobs), staticGates: async () => null, githubPort: () => spy });

    // The card's own red: nothing realigned, nothing pushed, the agent gets job and log.
    const red = await board(ejected(tip), [nodeHung, demoRed]).tryMerge("t-demo", "Demo della landing");
    expect(red).toMatchObject({ status: "skipped", code: "merge-queue-ejected-red" });
    const reason = red.status === "skipped" ? red.reason : "";
    expect(reason).toContain("check:demo");
    expect(reason).toContain("gh run view --job 9101 --log-failed -R o/r");
    expect(reason).toContain("error: check:demo failed");
    expect(git(dir, "rev-parse", BRANCH)).toBe(tip);
    expect(git(origin, "rev-parse", BRANCH)).toBe(tip);
    const fall = landFallout("merge-queue-ejected-red", { reason });
    expect(fall.status).toBe("in_progress");
    expect(fall.resume).toContain("error: check:demo failed");
    // The pre-review realign holds the same line.
    expect(await board(ejected(tip), [demoRed]).realign("t-demo")).toMatchObject({ ok: false, reason: expect.stringContaining("check:demo") });
    expect(git(origin, "rev-parse", BRANCH)).toBe(tip);

    // Environmental, or any other reason (a `manual` removal, the last one of #4143 live): the board
    // does not realign or push. The land waits; only a proven infrastructure fall asks GitHub to take
    // the head back, once (here the port refuses, so nothing is enqueued).
    for (const [json, jobs] of [[ejected(tip), [nodeHung]], [ejected(tip, "manual"), []], [ejected(tip, "manual"), [demoRed]], [ejected(tip, "failed_checks", 2), [nodeHung]]] as const) {
      const wait = await board(json, [...jobs]).tryMerge("t-demo", "Demo della landing");
      expect(wait).toMatchObject({ status: "skipped", code: "pull-request-waiting-ci" });
      expect(await board(json, [...jobs]).realign("t-demo")).toMatchObject({ ok: true, note: null });
      expect(git(dir, "rev-parse", BRANCH)).toBe(tip);
      expect(git(origin, "rev-parse", BRANCH)).toBe(tip);
    }
    expect(await board(ejected(tip), [nodeHung]).tryMerge("t-demo", "x")).toMatchObject({ reason: expect.stringContaining("Setup Node") });

    // Control: once the agent commits a fix the tip is past the ejected head, and the branch is realigned as before.
    git(dir, "switch", "-q", BRANCH); commit(dir, "demo-fix.txt"); git(dir, "switch", "-q", "main");
    // Nothing above, the red case and the four waiting cases included, re-armed or changed the PR.
    expect(calls.filter((c) => !/^(repo|requeueState)\(/.test(c))).toEqual([]);
    const fixed = await board(ejected(tip), [demoRed]).realign("t-demo");
    expect(fixed).toMatchObject({ ok: true, commit: expect.any(String) });
  }, WITH_REAL_GIT);

  test("(d) manual removal: approved AFTER it the board re-arms the PR once on the same head; approved BEFORE it nothing is called and the wait is said", async () => {
    const { dir } = behindRepo();
    const tip = git(dir, "rev-parse", BRANCH);
    // PR 4959 of 21/12: removed by hand at 02:32Z, head still the branch's tip.
    const manual = JSON.stringify({
      mergeCommit: null, mergeQueueEntry: null, mergedAt: null, number: 4959, state: "OPEN", headRefOid: tip,
      timelineItems: { nodes: [{ __typename: "AddedToMergeQueueEvent" }, { __typename: "RemovedFromMergeQueueEvent", reason: "manual", createdAt: "2026-12-21T02:32:00Z" }] },
    });
    const calls: string[] = [];
    const port = {
      repo: async () => ({ ok: true as const, value: "o/r" }),
      requeueState: async (_c: string, _r: string, pr: number) => { calls.push(`requeueState(${pr})`); return { ok: true as const, value: { id: "PR_4959", headRefOid: tip, mergeable: "MERGEABLE", requiredRed: [] } }; },
      enqueuePullRequest: async (_c: string, id: string, head: string) => { calls.push(`enqueue(${id}, ${head})`); return { ok: true as const, value: "enqueued" as const }; },
    } as unknown as GithubPort;
    const board = (approvedAt: string) => landOn(dir, { cardPullRequest: github(manual), githubPort: () => port, approvedAt: () => approvedAt, staticGates: async () => null });

    const before = await board("2026-12-21T02:00:00Z").tryMerge("t-demo", "Demo");
    expect(before).toMatchObject({ status: "skipped", code: "pull-request-waiting-ci", reason: expect.stringContaining("uscita dalla merge queue") });
    expect(calls).toEqual([]);

    const after = await board("2026-12-21T07:00:00Z").tryMerge("t-demo", "Demo");
    expect(after).toMatchObject({ status: "skipped", code: "pull-request-waiting-ci", note: expect.stringContaining("rimessa in coda") });
    expect(calls).toEqual(["requeueState(4959)", `enqueue(PR_4959, ${tip})`]);
  }, WITH_REAL_GIT);

  // One case per removal an approval puts back in the queue (LAND-23): narrowing the rule turns one red.
  const approvalBoard = (reason: string, approvals: { approvedAt: string; forcedAt?: string }, mergeable = "MERGEABLE") => {
    const { dir } = behindRepo();
    const tip = git(dir, "rev-parse", BRANCH);
    const calls: string[] = [];
    const port = {
      repo: async () => ({ ok: true as const, value: "o/r" }),
      requeueState: async () => ({ ok: true as const, value: { id: "PR_4959", headRefOid: tip, mergeable, requiredRed: [] } }),
      enqueuePullRequest: async (_c: string, id: string, head: string) => { calls.push(`enqueue(${id}, ${head})`); return { ok: true as const, value: "enqueued" as const }; },
    } as unknown as GithubPort;
    const removed = JSON.stringify({
      mergeCommit: null, mergeQueueEntry: null, mergedAt: null, number: 4959, state: "OPEN", headRefOid: tip,
      timelineItems: { nodes: [{ __typename: "AddedToMergeQueueEvent" }, { __typename: "RemovedFromMergeQueueEvent", reason, createdAt: "2026-12-21T02:32:00Z" }] },
    });
    const land = () => landOn(dir, { cardPullRequest: github(removed), githubPort: () => port, staticGates: async () => null,
      approvedAt: () => approvals.approvedAt, forcedAt: () => approvals.forcedAt ?? null }).tryMerge("t-demo", "Demo");
    return { land, calls, enqueued: `enqueue(PR_4959, ${tip})` };
  };
  const BEFORE = "2026-12-21T02:00:00Z";
  const AFTER = "2026-12-21T07:00:00Z";

  test.each(["merge_conflict", "queue_cleared", "roll_back", "branch_protections", ""])(
    "(e) removal '%s', mergeable again: a later approval re-arms it, an earlier one does not", async (reason) => {
      const early = approvalBoard(reason, { approvedAt: BEFORE });
      expect(await early.land()).toMatchObject({ status: "skipped", code: "pull-request-waiting-ci" });
      expect(early.calls).toEqual([]);
      const late = approvalBoard(reason, { approvedAt: AFTER });
      expect(await late.land()).toMatchObject({ code: "pull-request-waiting-ci", note: expect.stringContaining("rimessa in coda") });
      expect(late.calls).toEqual([late.enqueued]);
    }, WITH_REAL_GIT);

  test("(e) a forced approval after a removal by hand re-arms it too", async () => {
    const forced = approvalBoard("manual", { approvedAt: BEFORE, forcedAt: AFTER });
    expect(await forced.land()).toMatchObject({ note: expect.stringContaining("rimessa in coda") });
    expect(forced.calls).toEqual([forced.enqueued]);
  }, WITH_REAL_GIT);

  test("(e) a pull request still in conflict is not enqueued, and the land says why", async () => {
    const stuck = approvalBoard("merge_conflict", { approvedAt: AFTER }, "CONFLICTING");
    expect(await stuck.land()).toMatchObject({ code: "pull-request-waiting-ci", reason: expect.stringContaining("CONFLICTING") });
    expect(stuck.calls).toEqual([]);
  }, WITH_REAL_GIT);

  test("(e) failed checks: a plain approval never re-arms, one forced over the red does, once", async () => {
    const { dir } = behindRepo();
    const tip = git(dir, "rev-parse", BRANCH);
    const calls: string[] = [];
    const port = {
      repo: async () => ({ ok: true as const, value: "o/r" }),
      requeueState: async () => ({ ok: true as const, value: { id: "PR_4965", headRefOid: tip, mergeable: "MERGEABLE", requiredRed: [] } }),
      enqueuePullRequest: async (_c: string, id: string, head: string) => { calls.push(`enqueue(${id}, ${head})`); return { ok: true as const, value: "enqueued" as const }; },
    } as unknown as GithubPort;
    const red: GithubJob = { id: 9301, name: "e2e (6)", status: "completed", conclusion: "failure",
      steps: [{ name: "Run E2E tests (Playwright)", status: "completed", conclusion: "failure" }] };
    const thrownOut = JSON.stringify({
      mergeCommit: null, mergeQueueEntry: null, mergedAt: null, number: 4965, state: "OPEN", headRefOid: tip,
      timelineItems: { nodes: [{ __typename: "AddedToMergeQueueEvent" }, { __typename: "RemovedFromMergeQueueEvent", reason: "failed_checks", createdAt: "2026-12-22T10:06:00Z" }] },
    });
    const board = (forcedAt: string | null) => landOn(dir, { cardPullRequest: github(thrownOut), githubPort: () => port, staticGates: async () => null,
      approvedAt: () => "2999-01-01T00:00:00Z", forcedAt: () => forcedAt,
      ejection: { repo: async () => ({ ok: true as const, value: "o/r" }), evidence: async (): Promise<{ ok: true; value: EjectionEvidence }> => ({ ok: true, value: {
        run: { id: 1, html_url: "u" }, jobs: [red], log: async () => "", pullRequest: async () => ({ ok: true as const, value: { touched: [], green: false } }),
      } }) } });

    await board(null).tryMerge("t-demo", "Demo");
    expect(calls).toEqual([]);
    expect(await board("2999-01-01T00:00:00Z").tryMerge("t-demo", "Demo")).toMatchObject({ code: "pull-request-waiting-ci", note: expect.stringContaining("rimessa in coda") });
    expect(calls).toEqual([`enqueue(PR_4965, ${tip})`]);
    // Forced BEFORE the removal: the removal stands.
    await board("2000-01-01T00:00:00Z").tryMerge("t-demo", "Demo");
    expect(calls).toHaveLength(1);
  }, WITH_REAL_GIT);
});
