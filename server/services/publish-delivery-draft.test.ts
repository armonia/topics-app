/** @covers KANBAN-115 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { OpenPullRequest } from "./ci-evidence";
import { fakePort } from "./ci-evidence.testkit";
import { cardTag } from "./ci-supersede";
import { createPublishCardBranch } from "./publish-card-branch";
import { openDraftPullRequest, publishDeliveryBranch, resetPublishCachesForTests } from "./publish-delivery-branch";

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
  const MERGED_HEAD = "f".repeat(40);
  const merged = { number: 5361, state: "MERGED" as const, mergeCommit: "e".repeat(40), headRefOid: MERGED_HEAD, armed: false, dequeued: false, intoDefault: true, mergedAt: "2026-12-24T00:15:00Z" };
  function landed(originHead: string) {
    let drafts = 0;
    const { port } = fakePort({
      mergedPullRequests: async () => ({ ok: true, value: [merged] }),
      remoteHead: async () => ({ ok: true, value: originHead }),
      draftPullRequest: async () => { drafts += 1; return { ok: true, value: { number: 5379, url: "https://github.com/o/r/pull/5379" } }; },
    });
    return { port, drafts: () => drafts };
  }

  test("same head as the merged pull request: no draft", async () => {
    const h = landed(MERGED_HEAD);
    const out = await openDraftPullRequest("/repo", "topics/done", CARD, h.port);
    expect(h.drafts()).toBe(0);
    expect(out).toMatchObject({ ok: true, url: "https://github.com/o/r/pull/5361", merged: { number: 5361, mergeCommit: merged.mergeCommit } });
  });

  test("one commit more after the merged pull request: the draft is opened", async () => {
    const h = landed("d".repeat(40));
    const out = await openDraftPullRequest("/repo", "topics/more", CARD, h.port);
    expect(h.drafts()).toBe(1);
    expect(out).toEqual({ ok: true, url: "https://github.com/o/r/pull/5379" });
  });

  // The whole publish check, with git and the push faked: the card closes on the merged pull request.
  async function deliver(reopenedAt: string | null) {
    const h = landed(MERGED_HEAD);
    const closed: string[] = [];
    const comments: string[] = [];
    const run = async (_cwd: string, args: string[]) => ({ code: 0, stdout: args[0] === "rev-list" ? "3" : MERGED_HEAD, stderr: "" });
    const refusal = await createPublishCardBranch({
      resolveRef: async () => ({ repoPath: "/repo", branch: "topics/done" }),
      card: () => ({ claudeTaskId: undefined, deliveryCommit: null, deliveryBranch: "topics/done", status: "in_progress", reopenedAt }),
      publishModeOf: () => "github",
      addComment: () => {},
      landed: {
        svc: {
          settleLanded: ({ taskId }) => { closed.push(taskId); return { status: "done" }; },
          recordLandingState: () => {},
          addComment: ({ content }) => { comments.push(content); },
        },
        changed: () => {},
      },
      publish: (repo, branch, mode, _run, _push, _openPr, commit, taskId) => publishDeliveryBranch(
        repo, branch, mode, run, async () => ({ ok: true }), (r, b, t) => openDraftPullRequest(r, b, t, h.port), commit, taskId,
      ),
    })(CARD);
    return { refusal, closed, comments, drafts: h.drafts() };
  }

  test("the card closes as done, with the merged pull request as its proof", async () => {
    const out = await deliver(null);
    expect(out.closed).toEqual([CARD]);
    expect(out.comments.join()).toContain("#5361");
    expect(out.refusal).toContain("/pull/5361");
    expect(out.drafts).toBe(0);
  });

  test("a card reopened after the merge is not closed by it, and still gets no draft", async () => {
    const out = await deliver("2026-12-24T09:00:00Z");
    expect(out).toEqual({ refusal: null, closed: [], comments: [], drafts: 0 });
  });
});
