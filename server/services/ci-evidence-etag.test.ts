/**
 * Conditional GitHub reads of the CI measure: an unchanged run answers 304 and
 * costs no REST quota, a rate limit is never mistaken for the cached answer.
 *
 * @covers KANBAN-15
 */
import { describe, expect, test } from "bun:test";
import { ETAG_CACHE_MAX, conditionalApi, slimBody, splitIncluded } from "./ci-evidence";

describe("splitIncluded", () => {
  test("reads status, etag and body of a 200", () => {
    const got = splitIncluded('HTTP/2.0 200 OK\r\nEtag: W/"abc"\r\nX-Ratelimit-Remaining: 10\r\n\r\n{"jobs":[]}');
    expect(got).toEqual({ status: 200, etag: 'W/"abc"', body: '{"jobs":[]}' });
  });
  test("a 304 has no body", () => {
    expect(splitIncluded('HTTP/2.0 304 Not Modified\nEtag: "x"\n\n')).toEqual({ status: 304, etag: '"x"', body: "" });
  });
});

type Call = { argv: string[] };
type Reply = { code: number; out: string; err?: string };

/** A fake gh: records each argv and answers from a queue. */
function fakeGh(replies: Reply[]) {
  const calls: Call[] = [];
  const run = async (argv: string[]) => {
    calls.push({ argv });
    const r = replies.shift() ?? ok('"none"', "{}");
    return { code: r.code, out: r.out, err: r.err ?? "" };
  };
  return { calls, run: run as unknown as Parameters<typeof conditionalApi>[2] };
}
const ok = (etag: string, body: string): Reply => ({ code: 0, out: `HTTP/2.0 200 OK\nEtag: ${etag}\n\n${body}` });
const notModified = (etag: string): Reply => ({ code: 0, out: `HTTP/2.0 304 Not Modified\nEtag: ${etag}\n\n` });
const ifNoneMatch = (c: Call) => { const i = c.argv.indexOf("-H"); return i < 0 ? null : c.argv[i + 1]; };

// The cache is module-wide: each test uses its own paths.
let seq = 0;
const freshPath = (tag: string) => `repos/o/r/${tag}-${++seq}`;

describe("conditionalApi", () => {
  test("the second call sends If-None-Match with the first ETag", async () => {
    const p = freshPath("inm");
    const gh = fakeGh([ok('W/"e1"', '{"a":1}'), ok('W/"e2"', '{"a":2}')]);
    await conditionalApi(p, "/", gh.run);
    await conditionalApi(p, "/", gh.run);
    expect(ifNoneMatch(gh.calls[0]!)).toBeNull();
    expect(ifNoneMatch(gh.calls[1]!)).toBe('If-None-Match: W/"e1"');
  });

  test("a 304 answers with the cached body", async () => {
    const p = freshPath("304");
    const gh = fakeGh([ok('"e1"', '{"total":7}'), notModified('"e1"')]);
    await conditionalApi(p, "/", gh.run);
    const again = await conditionalApi(p, "/", gh.run);
    expect(again).toEqual({ code: 0, out: '{"total":7}', err: "" });
  });

  for (const status of [403, 429]) {
    test(`a ${status} rate limit is an error, never the cached body`, async () => {
      const p = freshPath(`rl${status}`);
      const limited = `HTTP/2.0 ${status} Forbidden\nX-Ratelimit-Remaining: 0\n\n{"message":"API rate limit exceeded"}`;
      const gh = fakeGh([ok('"e1"', '{"cached":true}'), { code: 1, out: limited, err: "gh: API rate limit exceeded" }]);
      await conditionalApi(p, "/", gh.run);
      const r = await conditionalApi(p, "/", gh.run);
      expect(r.code).not.toBe(0);
      expect(r.out).not.toContain("cached");
    });
  }

  test(`past ${ETAG_CACHE_MAX} entries the oldest one leaves`, async () => {
    const paths = Array.from({ length: ETAG_CACHE_MAX + 1 }, () => freshPath("cap"));
    const fill = fakeGh(paths.map((_, i) => ok(`"e${i}"`, "{}")));
    for (const p of paths) await conditionalApi(p, "/", fill.run);
    const probe = fakeGh([ok('"x"', "{}"), ok('"y"', "{}")]);
    // The survivor first: re-reading the evicted path stores it again and evicts another.
    await conditionalApi(paths[1]!, "/", probe.run);
    await conditionalApi(paths[0]!, "/", probe.run);
    expect(ifNoneMatch(probe.calls[0]!)).toBe('If-None-Match: "e1"'); // still there
    expect(ifNoneMatch(probe.calls[1]!)).toBeNull(); // evicted
  });

  test("the same path with a different query is a different entry", async () => {
    const base = freshPath("q");
    const gh = fakeGh([ok('"sha-a"', "{}"), ok('"sha-b"', "{}")]);
    await conditionalApi(`${base}?head_sha=a`, "/", gh.run);
    await conditionalApi(`${base}?head_sha=b`, "/", gh.run);
    expect(ifNoneMatch(gh.calls[1]!)).toBeNull();
  });
});

describe("slimBody", () => {
  // Every flat field GithubRun, GithubJob and main-ci-watch read.
  const run = { id: 5, head_sha: "abc", event: "pull_request", path: ".github/workflows/ci.yml", status: "completed",
    conclusion: "success", html_url: "u", run_attempt: 2 };
  const job = { id: 9, name: "unit", status: "completed", conclusion: "failure", html_url: "j",
    steps: [{ name: "t", status: "completed", conclusion: "failure" }] };
  const body = JSON.stringify({
    total_count: 1,
    workflow_runs: [{ ...run, repository: { big: "x".repeat(1000) }, head_repository: { big: "y" }, head_commit: { message: "m" } }],
    jobs: [{ ...job, steps: [{ ...job.steps[0], number: 3, started_at: "s" }] }],
  });

  test("keeps every field the readers use and drops nested objects", () => {
    const slim = JSON.parse(slimBody(body));
    expect(slim.total_count).toBe(1);
    expect(slim.workflow_runs[0]).toEqual(run);
    expect(slim.jobs[0]).toEqual(job);
  });

  test("the cache holds the slim copy, not the raw body", async () => {
    const p = freshPath("slim");
    const gh = fakeGh([ok('"s1"', body), notModified('"s1"')]);
    await conditionalApi(p, "/", gh.run);
    const cached = JSON.parse((await conditionalApi(p, "/", gh.run)).out);
    expect(cached.workflow_runs[0]).toEqual(run);
    expect(cached.workflow_runs[0].repository).toBeUndefined();
    expect(cached.jobs[0].steps[0].started_at).toBeUndefined();
  });

  test("a body that is not JSON passes through", () => {
    expect(slimBody("not json")).toBe("not json");
  });
});
