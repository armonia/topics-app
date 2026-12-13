/**
 * The land proof from merged pull requests answers "not merged" (false) or fails closed on every
 * answer that does not prove the delivered commit reached the default branch.  @covers LAND-05
 */
import { describe, expect, test } from "bun:test";
import type { QueuedPullRequest } from "./ci-evidence";
import { fetchMergedPullRequests, MERGED_PR_LIMIT, mergedPullRequestCarries, parseMergedPullRequests } from "./merged-pr-proof";

const SHA = "a".repeat(40);
const NEW = "b".repeat(40);
const pr = (over: Partial<QueuedPullRequest> = {}): QueuedPullRequest =>
  ({ number: 1, state: "MERGED", mergeCommit: "m", headRefOid: SHA, armed: false, dequeued: false, intoDefault: true, ...over });
/** Ancestry as git would say it: only `SHA` itself, nothing descends from it. */
const noDescent = async () => false;
const answer = (nodes: unknown[], hasNextPage = false) =>
  JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequests: { pageInfo: { hasNextPage }, nodes } } } });
const node = (n: number, base = "main", head = SHA) => ({ number: n, baseRefName: base, headRefOid: head, mergeCommit: { oid: "m" } });
const spawned = (code: number, out: string, err = "") => async () => ({ code, out, err }) as never;

describe("prova di atterraggio dalle PR unite", () => {
  test("PR unita sul ramo di default con la testa consegnata → unita", async () => {
    expect(await mergedPullRequestCarries({ ok: true, value: [pr()] }, SHA, noDescent)).toBe(true);
  });

  test("PR unita in un ramo diverso da quello di default → non unita", async () => {
    const pulls = parseMergedPullRequests(answer([node(1, "release")]));
    expect(pulls[0]!.intoDefault).toBe(false);
    expect(await mergedPullRequestCarries({ ok: true, value: pulls }, SHA, noDescent)).toBe(false);
  });

  test("testa che non discende dal commit consegnato (lavoro nuovo dopo il merge) → non unita", async () => {
    const asked: string[] = [];
    const got = await mergedPullRequestCarries({ ok: true, value: [pr({ headRefOid: NEW })] }, SHA, async (d, h) => { asked.push(`${d}..${h}`); return false; });
    expect(got).toBe(false);
    expect(asked).toEqual([`${SHA}..${NEW}`]);
  });

  test(`più di ${MERGED_PR_LIMIT} PR unite → fail closed`, async () => {
    const many = Array.from({ length: MERGED_PR_LIMIT }, (_, i) => node(i + 1));
    expect(() => parseMergedPullRequests(answer(many, true))).toThrow(/more than 20/);
    expect(() => parseMergedPullRequests(answer([...many, node(99)]))).toThrow(/more than 20/);
    const got = await fetchMergedPullRequests("/tmp", "o/n", "b", spawned(0, answer(many, true)));
    expect(got.ok).toBe(false);
    expect(await mergedPullRequestCarries(got, SHA, noDescent)).toBe(false);
  });

  test("GitHub in errore o in rate limit → fail closed", async () => {
    for (const run of [spawned(1, "", "HTTP 502: Bad Gateway"), spawned(1, "", "API rate limit exceeded"), spawned(0, "{\"errors\":[{\"type\":\"RATE_LIMITED\"}]}"), spawned(0, "not json")]) {
      const got = await fetchMergedPullRequests("/tmp", "o/n", "b", run);
      expect(got.ok).toBe(false);
      expect(await mergedPullRequestCarries(got, SHA, async () => true)).toBe(false);
    }
  });
});
