/**
 * A card whose pull request is in GitHub's merge queue, or already merged by it (18/12, cards
 * 5f72fa4e and 7a60e80e): the merge group decides, and a merge on main closes the card.
 * GitHub's answers below have the shape of `gh pr view --json state,mergedAt,mergeQueueEntry,mergeCommit,number`.
 * @covers LAND-23
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTaskAutoMerge, landFallout, type AutoMergeDeps } from "./task-automerge";
import { parseCardPullRequest, type CardPullRequestReader } from "./card-pull-request";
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
const MERGED = `{"mergeCommit":{"oid":"${MAIN_COMMIT}"},"mergeQueueEntry":null,"mergedAt":"2026-12-18T22:48:11Z","number":4097,"state":"MERGED"}`;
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
  test("(1) an in-progress card with its PR MERGED into main closes as done, the main commit in its thread", async () => {
    const db = freshDb(); const svc = createTaskService(db);
    const id = svc.create({ projectId: "pX", text: "Banner della chiave" }).id;
    db.prepare("UPDATE tasks SET status = 'in_progress', dispatch_state = 'queued', landing_state = 'unlanded', delivery_branch = ? WHERE id = ?").run("topics/ruby-kingdom", id);
    const card = { id, status: "in_progress", landingState: "unlanded", branch: "topics/ruby-kingdom", repoPath: "/nowhere" };

    const out = await settleMergedPullRequests({
      cards: [card], readPullRequest: github(MERGED), onMerged: (c, pr) => closeCardMergedOnGithub(svc, c, pr),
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
      readPullRequest: (() => { let n = 0; return async (...a: Parameters<CardPullRequestReader>) => (n++ ? { ok: false as const, error: "502" } : github(QUEUED)(...a)); })(),
      onMerged: (c, pr) => closeCardMergedOnGithub(svc, c, pr),
    });
    expect(still).toEqual({ merged: 0, open: 1, unknown: 1 });
    expect(svc.get(other)!.task.status).toBe("in_progress");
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
});
