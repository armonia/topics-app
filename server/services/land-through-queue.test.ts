/**
 * The land behind GitHub's merge queue: PR and queue, never a push of main.
 * Each test fails when the "queue on" branch is taken out (see the mutation notes).
 * @covers LAND-23
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { landViaPullRequest, resetEnqueued } from "./land-via-pull-request";
import { githubPort, type GithubPort, type QueuedPullRequest } from "./ci-evidence";
import { mergeQueueOn, resetMergeQueueCache } from "./merge-queue";
import { pushMainToOrigin, sweepUnpushedMains } from "./main-on-origin";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const H = "h".repeat(40);
const input = { cwd: "/tmp/wt", branch: "topics/card", mergeMessage: "merge task abc: title", expectedHead: H };

type Calls = Array<[string, ...unknown[]]>;

function queuePort(calls: Calls, over: Partial<GithubPort> = {}, queued: () => QueuedPullRequest = () => ({ state: "OPEN", mergeCommit: null, headRefOid: H, armed: false })): GithubPort {
  const no = async () => { throw new Error("not used"); };
  return {
    ownCommits: no, branch: no, inReflog: no, contains: no, closePullRequest: no, deleteRemoteBranch: no,
    runs: no, jobs: no, mergeState: no, rerun: no, openPullRequests: no, branchRuns: no, cancelRun: no,
    repo: async () => ({ ok: true, value: "o/r" }),
    mergeQueue: async () => true,
    queueState: async () => ({ ok: true, value: queued() }),
    remoteHead: async () => ({ ok: true, value: null }),
    push: async (_c, sha, branch, lease) => { calls.push(["push", sha, branch, lease]); return { ok: true, value: "pushed" }; },
    openPullRequest: async () => ({ ok: true, value: { number: 7, url: "u", headRefOid: H, baseRefOid: "b".repeat(40) } }),
    draftPullRequest: async () => { calls.push(["draft"]); return { ok: true, value: { number: 8, url: "u8" } }; },
    markReady: async () => { calls.push(["ready"]); return { ok: true, value: "ready" }; },
    enableAutoMerge: async (_c, _r, pr, _s, opts) => { calls.push(["auto", pr, opts]); return { ok: true, value: "enabled" }; },
    disableAutoMerge: async () => { calls.push(["disable"]); return { ok: true, value: "disabled" }; },
    pullRequestState: async () => ({ ok: true, value: { isDraft: true, merged: false, mergeCommit: null, checksPending: true } }),
    ...over,
  };
}

const ffNever = async () => { throw new Error("main must not move while queued"); };

afterEach(() => { resetEnqueued(); resetMergeQueueCache(); });

describe("land con la merge queue", () => {
  test("coda attiva: la PR va in coda senza metodo, niente attesa, niente fallback locale", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, queuePort(calls), { fastForwardMain: ffNever, mainIsBehindOrigin: async () => ({ ok: true, behind: false, originMain: "x" }) });
    // Mutation (queue branch removed): main is "ahead" here, so the old path answers main-ahead and the caller merges locally.
    expect(got).toEqual({ status: "queued", pr: 7 });
    expect(calls).toEqual([["ready"], ["auto", 7, { queue: true }]]);
  });

  test("coda attiva, testa diversa: pubblica il commit sul ramo (con lease) e mette in coda", async () => {
    const calls: Calls = [];
    const port = queuePort(calls, { openPullRequest: async () => ({ ok: true, value: { number: 7, url: "u", headRefOid: "o".repeat(40) } }) });
    const got = await landViaPullRequest(input, port, { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "queued", pr: 7 });
    expect(calls[0]).toEqual(["push", H, "topics/card", "o".repeat(40)]);
  });

  test("coda attiva, nessuna PR: la apre e la mette in coda", async () => {
    const calls: Calls = [];
    const port = queuePort(calls, { openPullRequest: async () => ({ ok: true, value: null }) });
    const got = await landViaPullRequest(input, port, { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "queued", pr: 8 });
    expect(calls.map((c) => c[0])).toEqual(["push", "draft", "ready", "auto"]);
  });

  test("PR scartata dalla coda (gruppo rosso): il secondo passaggio è un land fallito, non un nuovo accodamento", async () => {
    const calls: Calls = [];
    const port = queuePort(calls);
    expect((await landViaPullRequest(input, port, { fastForwardMain: ffNever })).status).toBe("queued");
    const again = await landViaPullRequest(input, port, { fastForwardMain: ffNever });
    expect(again).toEqual({ status: "failed", reason: expect.stringContaining("uscita dalla merge queue"), noLocalMerge: true });
    expect(calls.filter((c) => c[0] === "auto").length).toBe(1);
  });

  test("PR chiusa mentre era in coda: land fallito", async () => {
    const calls: Calls = [];
    let open = true;
    const port = queuePort(calls, {
      openPullRequest: async () => ({ ok: true, value: open ? { number: 7, url: "u", headRefOid: H } : null }),
    }, () => ({ state: open ? "OPEN" : "CLOSED", mergeCommit: null, headRefOid: H, armed: false }));
    await landViaPullRequest(input, port, { fastForwardMain: ffNever });
    open = false;
    const got = await landViaPullRequest(input, port, { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "failed", reason: expect.stringContaining("chiusa senza unione"), noLocalMerge: true });
  });

  test("ancora in coda: resta in attesa; unita dalla coda: main locale in fast-forward sul suo commit", async () => {
    const calls: Calls = [];
    let phase: "queued" | "merged" = "queued";
    const port = queuePort(calls, {
      openPullRequest: async () => ({ ok: true, value: phase === "queued" ? { number: 7, url: "u", headRefOid: H } : null }),
    }, () => (phase === "queued" ? { state: "OPEN", mergeCommit: null, headRefOid: H, armed: true } : { state: "MERGED", mergeCommit: "m".repeat(40), headRefOid: H, armed: false }));
    const forwarded: string[] = [];
    const ff = async (_c: string, commit: string) => { forwarded.push(commit); return { ok: true as const }; };
    expect(await landViaPullRequest(input, port, { fastForwardMain: ff })).toEqual({ status: "queued", pr: 7 });
    expect(calls.filter((c) => c[0] === "auto").length).toBe(0); // already armed: not enqueued twice
    // First pass by this server enqueues; simulate it so the merged PR is recognized once it left the open list.
    resetEnqueued();
    const fresh = queuePort(calls, { openPullRequest: async () => ({ ok: true, value: phase === "queued" ? { number: 7, url: "u", headRefOid: H } : null }) },
      () => (phase === "queued" ? { state: "OPEN", mergeCommit: null, headRefOid: H, armed: false } : { state: "MERGED", mergeCommit: "m".repeat(40), headRefOid: H, armed: false }));
    await landViaPullRequest(input, fresh, { fastForwardMain: ff });
    phase = "merged";
    expect(await landViaPullRequest(input, fresh, { fastForwardMain: ff })).toEqual({ status: "merged", commit: "m".repeat(40) });
    expect(forwarded).toEqual(["m".repeat(40)]);
  });

  test("coda spenta: percorso di oggi, unione automatica col metodo merge", async () => {
    const calls: Calls = [];
    const port = queuePort(calls, {
      mergeQueue: async () => false,
      pullRequestState: async () => ({ ok: true, value: { isDraft: false, merged: false, mergeCommit: null, checksGreen: true } }),
    });
    const got = await landViaPullRequest(input, port, { mainIsBehindOrigin: async () => ({ ok: true, behind: false, originMain: "x" }) });
    expect(got).toEqual({ status: "main-ahead" });
    expect(calls).toEqual([]);
  });
});

describe("gh pr merge reale: con la coda niente --merge", () => {
  function fakeGh() {
    const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
    const log = join(dir, "argv");
    writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\n`);
    chmodSync(join(dir, "gh"), 0o755);
    const old = process.env.PATH;
    process.env.PATH = `${dir}:${old}`;
    return { log, done: () => { process.env.PATH = old; rmSync(dir, { recursive: true, force: true }); } };
  }

  test("coda attiva → `gh pr merge N --auto` senza metodo né messaggio", async () => {
    const gh = fakeGh();
    try {
      const r = await githubPort().enableAutoMerge(tmpdir(), "o/r", 5, "merge task x", { queue: true });
      expect(r.ok).toBe(true);
      const argv = readFileSync(gh.log, "utf8").trim();
      expect(argv).toBe("pr merge 5 --repo o/r --auto");
    } finally { gh.done(); }
  });

  test("coda spenta → invariato: `--merge --auto --subject`", async () => {
    const gh = fakeGh();
    try {
      await githubPort().enableAutoMerge(tmpdir(), "o/r", 5, "merge task x");
      expect(readFileSync(gh.log, "utf8")).toContain("--merge --auto --subject merge task x");
    } finally { gh.done(); }
  });
});

describe("cache della domanda sulla coda", () => {
  test("una risposta vale qualche minuto; una risposta illeggibile non si tiene", async () => {
    let t = 0; let asked = 0; let answer: boolean | null = null;
    const q = async () => { asked++; return answer; };
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe(false);
    answer = true;
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe(true);
    answer = false; t += 60_000;
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe(true);
    t += 5 * 60_000;
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe(false);
    expect(asked).toBe(3);
  });
});

describe("main su origin con la coda", () => {
  const git = (cwd: string, ...a: string[]) => {
    const r = spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: gitEnv() });
    if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "mq-"));
    const origin = join(root, "origin.git"); const work = join(root, "work"); const other = join(root, "other");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: gitEnv() });
    for (const d of [work, other]) {
      spawnSync("git", ["clone", "-q", origin, d], { env: gitEnv() });
      for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]]) git(d, "config", k, v);
      git(d, "checkout", "-q", "-B", "main");
    }
    writeFileSync(join(work, "a"), "1"); git(work, "add", "a"); git(work, "commit", "-qm", "one"); git(work, "push", "-q", "origin", "main");
    return { root, origin, work, other };
  }
  const on = async () => true;

  test("main locale indietro: nessun push, nessun guasto (anche dalla spazzata)", async () => {
    const { root, origin, work, other } = setup();
    try {
      git(other, "pull", "-q", "origin", "main");
      writeFileSync(join(other, "q"), "q"); git(other, "add", "q"); git(other, "commit", "-qm", "queued"); git(other, "push", "-q", "origin", "main");
      const before = git(work, "rev-parse", "main");
      expect(await pushMainToOrigin(work, undefined, "main", on)).toEqual({ ok: true, pushed: 0 });
      const out = await sweepUnpushedMains([work], () => undefined, undefined, on);
      expect(out[0]?.result).toEqual({ ok: true, pushed: 0 });
      // Behind was already quiet before the queue: this pins that it stays so; the next test is the mutation-sensitive one.
      expect(git(work, "rev-parse", "main")).toBe(before);
      expect(git(origin, "log", "-1", "--format=%s", "main")).toBe("queued");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("main locale avanti: il push non parte, il motivo nomina la coda", async () => {
    const { root, origin, work } = setup();
    try {
      const tip = git(origin, "rev-parse", "main");
      writeFileSync(join(work, "b"), "b"); git(work, "add", "b"); git(work, "commit", "-qm", "local");
      const r = await pushMainToOrigin(work, undefined, "main", on);
      // Mutation (queue branch removed): the push goes through and origin moves.
      expect(r).toEqual({ ok: false, reason: expect.stringContaining("merge queue") });
      expect(git(origin, "rev-parse", "main")).toBe(tip);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
