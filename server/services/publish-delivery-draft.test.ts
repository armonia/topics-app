/** @covers KANBAN-115, KANBAN-163 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { OpenPullRequest } from "./ci-evidence";
import { fakePort } from "./ci-evidence.testkit";
import { cardTag } from "./ci-supersede";
import { fetchMergedPullRequests } from "./merged-pr-proof";
import { createPublishCardBranch } from "./publish-card-branch";
import { openDraftPullRequest, publishDeliveryBranch, resetPublishCachesForTests } from "./publish-delivery-branch";
import { freshDb, svc, PID } from "./tasks-test-db";

const CARD = "5837be63-aaaa";
const pr = (number: number, headRefName: string, title: string, isDraft = true): OpenPullRequest => ({
  number, url: `https://github.com/o/r/pull/${number}`, headRefName, title, isDraft,
});
// The cleanup runs in the background: let it finish before reading what it did.
const settle = () => new Promise((r) => setTimeout(r, 0));

function harness(open: OpenPullRequest[], current = 20, listDelay?: Promise<void>) {
  const titles: string[] = [];
  const titled: Array<{ n: number; title: string }> = [];
  const closed: number[] = [];
  const { port } = fakePort({
    draftPullRequest: async (_cwd, _repo, _branch, title) => { titles.push(title); return { ok: true, value: { number: current, url: `https://github.com/o/r/pull/${current}` } }; },
    openPullRequests: async () => { await listDelay; return { ok: true, value: open }; },
    setPullRequestTitle: async (_cwd, _repo, n, title) => { titled.push({ n, title }); return { ok: true, value: "titled" }; },
    closePullRequest: async (_cwd, _repo, n) => { closed.push(n); return { ok: true, value: "closed" }; },
    branchRuns: async () => ({ ok: true, value: [] }),
  });
  return { port, titles, titled, closed };
}

describe("openDraftPullRequest", () => {
  // The cleanup runs once per (card, draft): every case here reuses the same pair.
  beforeEach(() => resetPublishCachesForTests());

  test("titles the draft with the card tag", async () => {
    const h = harness([pr(20, "topics/new", `board: topics/new ${cardTag(CARD)}`)]);
    const out = await openDraftPullRequest("/tmp", "topics/new", CARD, h.port);
    await settle();
    expect(out).toEqual({ ok: true, url: "https://github.com/o/r/pull/20" });
    expect(h.titles).toEqual([`board: topics/new ${cardTag(CARD)}`]);
    expect(h.titled).toEqual([]);
  });

  test("closes the card's earlier rounds only: never another card, an untagged PR, main or the current one", async () => {
    const h = harness([
      pr(20, "topics/new", `board: topics/new ${cardTag(CARD)}`),
      pr(11, "topics/old-1", `board: topics/old-1 ${cardTag(CARD)}`),
      pr(12, "topics/old-2", `board: topics/old-2 ${cardTag(CARD)}`),
      pr(13, "topics/else", `board: topics/else ${cardTag("99999999")}`),
      pr(14, "topics/legacy", "board: topics/legacy"),
      pr(15, "main", `board: main ${cardTag(CARD)}`),
    ]);
    await openDraftPullRequest("/tmp", "topics/new", CARD, h.port);
    await settle();
    expect(h.closed.sort()).toEqual([11, 12]);
  });

  test("an existing draft of the branch without the tag is titled so later rounds see it", async () => {
    const h = harness([pr(20, "topics/new", "board: topics/new")]);
    await openDraftPullRequest("/tmp", "topics/new", CARD, h.port);
    await settle();
    expect(h.titled).toEqual([{ n: 20, title: `board: topics/new ${cardTag(CARD)}` }]);
    expect(h.closed).toEqual([]);
  });

  test("without a card id nothing is tagged or closed", async () => {
    const h = harness([pr(11, "topics/old-1", `board: topics/old-1 ${cardTag(CARD)}`)]);
    await openDraftPullRequest("/tmp", "topics/new", null, h.port);
    await settle();
    expect(h.titles).toEqual(["board: topics/new"]);
    expect(h.closed).toEqual([]);
  });

  test("a round marked ready or in the merge queue is never closed", async () => {
    const h = harness([
      pr(20, "topics/new", `board: topics/new ${cardTag(CARD)}`),
      pr(11, "topics/old-ready", `board: topics/old-ready ${cardTag(CARD)}`, false),
      pr(12, "topics/old-draft", `board: topics/old-draft ${cardTag(CARD)}`),
    ]);
    await openDraftPullRequest("/tmp", "topics/new", CARD, h.port);
    await settle();
    expect(h.closed).toEqual([12]);
  });

  test("a slow cleanup does not delay the answer", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const h = harness([pr(20, "topics/new", `board: topics/new ${cardTag(CARD)}`), pr(11, "topics/old", `board: topics/old ${cardTag(CARD)}`)], 20, gate);
    const out = await openDraftPullRequest("/tmp", "topics/new", CARD, h.port);
    expect(out).toEqual({ ok: true, url: "https://github.com/o/r/pull/20" });
    expect(h.closed).toEqual([]);
    release();
    await settle(); await settle();
    expect(h.closed).toEqual([11]);
  });
});

describe("a branch a merged pull request already carries", () => {
  beforeEach(() => resetPublishCachesForTests());
  // PR #5361 of `topics/prompt-flock`, the case of 24/12: its real values (read over REST) in the shape of the
  // GraphQL answer of `merged-pr-proof.ts`. #5379 was opened on this same head nine minutes after the merge.
  const BRANCH = "topics/prompt-flock";
  const MERGED_HEAD = "f263367c620fa0dea280553055f7f4fbd657c8bf";
  const MERGE_COMMIT = "a8e6b1adea65d984405a611823ac7dc109f20389";
  const MERGED_AT = "2026-12-24T00:15:17Z";
  const RECORDED = {
    data: { repository: { defaultBranchRef: { name: "main" }, pullRequests: {
      pageInfo: { hasNextPage: false },
      nodes: [{ number: 5361, baseRefName: "main", headRefOid: MERGED_HEAD, mergedAt: MERGED_AT, mergeCommit: { oid: MERGE_COMMIT } }],
    } } },
  };

  /** Answers as GitHub does: only what the query asks for, so a field dropped from the query is missing here too. */
  const github = async (argv: string[]) => {
    const query = argv.find((a) => a.startsWith("query="))!;
    const out = JSON.stringify(RECORDED, (key, value) => (/^\D/.test(key) && !new RegExp(`\\b${key}\\b`).test(query) && key !== "data" ? undefined : value));
    return { code: 0, out, err: "" };
  };

  function landed(originHead: string) {
    let drafts = 0;
    const { port } = fakePort({
      mergedPullRequests: (cwd, repo, branch) => fetchMergedPullRequests(cwd, repo, branch, github as never),
      remoteHead: async () => ({ ok: true, value: originHead }),
      draftPullRequest: async () => { drafts += 1; return { ok: true, value: { number: 5379, url: "https://github.com/o/r/pull/5379" } }; },
    });
    return { port, drafts: () => drafts };
  }

  test("same head as the merged pull request: no draft", async () => {
    const h = landed(MERGED_HEAD);
    const out = await openDraftPullRequest("/repo", BRANCH, CARD, h.port);
    expect(h.drafts()).toBe(0);
    expect(out).toEqual({
      ok: true,
      url: "https://github.com/o/r/pull/5361",
      merged: { number: 5361, url: "https://github.com/o/r/pull/5361", headRefOid: MERGED_HEAD, mergeCommit: MERGE_COMMIT, mergedAt: MERGED_AT },
    });
  });

  test("one commit more after the merged pull request: the draft is opened", async () => {
    const h = landed("d".repeat(40));
    const out = await openDraftPullRequest("/repo", BRANCH, CARD, h.port);
    expect(h.drafts()).toBe(1);
    expect(out).toEqual({ ok: true, url: "https://github.com/o/r/pull/5379" });
  });

  // The real task service on a test database: the card gets where it is through the normal transitions.
  function board() {
    const clock = { t: Date.parse("2026-12-23T20:00:00.000Z") };
    const tasks = svc(freshDb(), clock);
    const id = tasks.create({ projectId: PID, text: "feature", status: "todo" }).id;
    expect(tasks.claim({ taskId: id, cap: 5, maxAttempts: 3 })).not.toBeNull();
    tasks.setDispatchState({ taskId: id, state: "working" });
    /** Delivered to review and sent back by a person at `at`: the service writes `reopenedAt`. */
    const sendBack = (at: string) => {
      tasks.update({ taskId: id, actor: "agent", by: "agent", patch: { status: "review", summary: "delivered" } });
      clock.t = Date.parse(at);
      tasks.update({ taskId: id, actor: "human", by: "umano", patch: { status: "in_progress" } });
    };
    return { tasks, id, sendBack, task: () => tasks.get(id)!.task, thread: () => tasks.get(id)!.comments.map((c) => c.content).join("\n") };
  }

  // The whole publish check, with git and the push faked.
  async function deliver(b: ReturnType<typeof board>) {
    const h = landed(MERGED_HEAD);
    const run = async (_cwd: string, args: string[]) => ({ code: 0, stdout: args[0] === "rev-list" ? "3" : MERGED_HEAD, stderr: "" });
    const refusal = await createPublishCardBranch({
      resolveRef: async () => ({ repoPath: "/repo", branch: BRANCH }),
      card: (taskId) => b.tasks.get(taskId)?.task,
      publishModeOf: () => "github",
      addComment: (input) => { b.tasks.addComment(input); },
      landed: { svc: b.tasks, changed: () => {} },
      publish: (repo, branch, mode, _run, _push, _openPr, commit, taskId) => publishDeliveryBranch(
        repo, branch, mode, run, async () => ({ ok: true }), (r, br, t) => openDraftPullRequest(r, br, t, h.port), commit, taskId,
      ),
    })(b.id);
    return { refusal, drafts: h.drafts() };
  }

  test("the card closes as done, with the merged pull request as its proof", async () => {
    const b = board();
    expect(b.task()).toMatchObject({ status: "in_progress", deliveryCommit: null });
    const out = await deliver(b);
    expect(b.task()).toMatchObject({ status: "done", landingState: "landed", dispatchState: null });
    expect(b.thread()).toContain("#5361");
    expect(b.thread()).toContain(MERGE_COMMIT);
    expect(out.refusal).toContain("/pull/5361");
    expect(out.drafts).toBe(0);
  });

  test("a card reopened after the merge is not closed by it, and still gets no draft", async () => {
    const b = board();
    b.sendBack("2026-12-24T09:00:00.000Z");
    expect(b.task().reopenedAt).toBe("2026-12-24T09:00:00.000Z");
    const out = await deliver(b);
    expect(b.task().status).toBe("in_progress");
    expect(b.thread()).not.toContain("è entrata su main");
    expect(out).toEqual({ refusal: null, drafts: 0 });
  });

  test("a card reopened before the merge is closed by it", async () => {
    const b = board();
    b.sendBack("2026-12-23T23:00:00.000Z");
    await deliver(b);
    expect(b.task().status).toBe("done");
  });

  test("a card with an open step stays open, keeps its agent's chip and goes on delivering", async () => {
    const b = board();
    b.tasks.create({ projectId: PID, text: "step", parentTaskId: b.id });
    const out = await deliver(b);
    expect(b.task()).toMatchObject({ status: "in_progress", dispatchState: "working" });
    expect(out).toEqual({ refusal: null, drafts: 0 });
    expect(b.thread()).toContain("Pull request: https://github.com/o/r/pull/5361");
  });
});
