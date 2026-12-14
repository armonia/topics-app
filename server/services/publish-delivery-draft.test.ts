/** @covers KANBAN-115 */
import { describe, expect, test } from "bun:test";
import type { OpenPullRequest } from "./ci-evidence";
import { fakePort } from "./ci-evidence.testkit";
import { cardTag } from "./ci-supersede";
import { openDraftPullRequest } from "./publish-delivery-branch";

const CARD = "5837be63-aaaa";
const pr = (number: number, headRefName: string, title: string): OpenPullRequest => ({
  number, url: `https://github.com/o/r/pull/${number}`, headRefName, title,
});

function harness(open: OpenPullRequest[], current = 20) {
  const titles: string[] = [];
  const retitled: Array<{ n: number; title: string }> = [];
  const closed: number[] = [];
  const { port } = fakePort({
    draftPullRequest: async (_cwd, _repo, _branch, title) => { titles.push(title); return { ok: true, value: { number: current, url: `https://github.com/o/r/pull/${current}` } }; },
    openPullRequests: async () => ({ ok: true, value: open }),
    retitlePullRequest: async (_cwd, _repo, n, title) => { retitled.push({ n, title }); return { ok: true, value: "retitled" }; },
    closePullRequest: async (_cwd, _repo, n) => { closed.push(n); return { ok: true, value: "closed" }; },
    branchRuns: async () => ({ ok: true, value: [] }),
  });
  return { port, titles, retitled, closed };
}

describe("openDraftPullRequest", () => {
  test("titles the draft with the card tag", async () => {
    const h = harness([pr(20, "topics/new", `board: topics/new ${cardTag(CARD)}`)]);
    const out = await openDraftPullRequest("/tmp", "topics/new", CARD, h.port);
    expect(out).toEqual({ ok: true, url: "https://github.com/o/r/pull/20" });
    expect(h.titles).toEqual([`board: topics/new ${cardTag(CARD)}`]);
    expect(h.retitled).toEqual([]);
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
    expect(h.closed.sort()).toEqual([11, 12]);
  });

  test("an existing draft of the branch without the tag is retitled so later rounds see it", async () => {
    const h = harness([pr(20, "topics/new", "board: topics/new")]);
    await openDraftPullRequest("/tmp", "topics/new", CARD, h.port);
    expect(h.retitled).toEqual([{ n: 20, title: `board: topics/new ${cardTag(CARD)}` }]);
    expect(h.closed).toEqual([]);
  });

  test("without a card id nothing is tagged or closed", async () => {
    const h = harness([pr(11, "topics/old-1", `board: topics/old-1 ${cardTag(CARD)}`)]);
    await openDraftPullRequest("/tmp", "topics/new", null, h.port);
    expect(h.titles).toEqual(["board: topics/new"]);
    expect(h.closed).toEqual([]);
  });
});
