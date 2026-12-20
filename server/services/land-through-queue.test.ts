/**
 * The land behind GitHub's merge queue: PR and queue, never a push of main.
 * Each test fails when the "queue on" branch is taken out (see the mutation notes).
 * @covers LAND-23
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { landViaPullRequest } from "./land-via-pull-request";
import { githubPort, type GithubPort, type QueuedPullRequest } from "./ci-evidence";
import type { RequeueState } from "./merge-queue-graphql";
import { classifyMergeGroup, type MergeGroupRun } from "./merge-group-verdict";
import sample from "./__fixtures__/merge-group-run-50617962556-jobs.json";
import { mergeQueueOn, resetMergeQueueCache, setMergeQueueStore, type QueueStore } from "./merge-queue";
import { pushMainToOrigin, sweepUnpushedMains } from "./main-on-origin";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const H = "h".repeat(40);
const input = { cwd: "/tmp/wt", branch: "topics/card", mergeMessage: "merge task abc: title", expectedHead: H };

type Calls = Array<[string, ...unknown[]]>;

const OPEN: QueuedPullRequest = { number: 7, state: "OPEN", mergeCommit: null, headRefOid: H, armed: false, dequeued: false };

function queuePort(calls: Calls, over: Partial<GithubPort> = {}, queued: () => QueuedPullRequest | null = () => OPEN): GithubPort {
  const no = async () => { throw new Error("not used"); };
  return {
    ownCommits: no, branch: no, inReflog: no, closePullRequest: no, deleteRemoteBranch: no,
    runs: no, jobs: no, mergeState: no, rerun: no, openPullRequests: no, branchRuns: no, cancelRun: no,
    contains: async () => ({ ok: true, value: false }),
    repo: async () => ({ ok: true, value: "o/r" }),
    mergeQueue: async () => "on",
    queueState: async () => ({ ok: true, value: queued() }),
    remoteHead: async () => ({ ok: true, value: null }),
    push: async (_c, sha, branch, lease) => { calls.push(["push", sha, branch, lease]); return { ok: true, value: "pushed" }; },
    openPullRequest: async () => { throw new Error("the queue path reads queueState, not the open list"); },
    draftPullRequest: async () => { calls.push(["draft"]); return { ok: true, value: { number: 8, url: "u8" } }; },
    markReady: async () => { calls.push(["ready"]); return { ok: true, value: "ready" }; },
    enableAutoMerge: async (_c, _r, pr, _s, opts) => { calls.push(["auto", pr, opts]); return { ok: true, value: "enabled" }; },
    disableAutoMerge: async () => { calls.push(["disable"]); return { ok: true, value: "disabled" }; },
    pullRequestState: async () => ({ ok: true, value: { isDraft: true, merged: false, mergeCommit: null, checksPending: true } }),
    ...over,
  };
}

const ffNever = async () => { throw new Error("main must not move while queued"); };
const M = "m".repeat(40);

let disk: Record<string, { on: boolean; at: number }> = {};
const memoryStore: QueueStore = { load: () => ({ ...disk }), save: (all) => { disk = { ...all }; } };
beforeEach(() => { disk = {}; setMergeQueueStore(memoryStore); });
afterEach(() => { resetMergeQueueCache(); });
const fetchOk = async () => ({ ok: true as const });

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
    const got = await landViaPullRequest(input, queuePort(calls, {}, () => ({ ...OPEN, headRefOid: "o".repeat(40) })), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "queued", pr: 7 });
    expect(calls[0]).toEqual(["push", H, "topics/card", "o".repeat(40)]);
  });

  test("coda attiva, nessuna PR: la apre e la mette in coda", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, queuePort(calls, {}, () => null), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "queued", pr: 8 });
    expect(calls.map((c) => c[0])).toEqual(["push", "draft", "ready", "auto"]);
  });

  test("PR scartata dalla coda (gruppo rosso): land fallito, non un nuovo accodamento", async () => {
    const calls: Calls = [];
    const again = await landViaPullRequest(input, queuePort(calls, {}, () => ({ ...OPEN, dequeued: true })), { fastForwardMain: ffNever });
    expect(again).toEqual({ status: "failed", reason: expect.stringContaining("uscita dalla merge queue"), noLocalMerge: true });
    expect(calls).toEqual([]);
  });

  test("PR chiusa mentre era in coda: land fallito", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, queuePort(calls, {}, () => ({ ...OPEN, state: "CLOSED" })), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "failed", reason: expect.stringContaining("chiusa senza unione"), noLocalMerge: true });
    expect(calls).toEqual([]);
  });

  test("ancora in coda: resta in attesa senza riaccodare", async () => {
    const calls: Calls = [];
    expect(await landViaPullRequest(input, queuePort(calls, {}, () => ({ ...OPEN, armed: true })), { fastForwardMain: ffNever })).toEqual({ status: "queued", pr: 7 });
    expect(calls).toEqual([]);
  });

  test("coda spenta: percorso di oggi, unione automatica col metodo merge", async () => {
    const calls: Calls = [];
    const port = queuePort(calls, {
      mergeQueue: async () => "off",
      openPullRequest: async () => ({ ok: true, value: { number: 7, url: "u", headRefOid: H, baseRefOid: "b".repeat(40) } }),
      pullRequestState: async () => ({ ok: true, value: { isDraft: false, merged: false, mergeCommit: null, checksGreen: true } }),
    });
    const got = await landViaPullRequest(input, port, { mainIsBehindOrigin: async () => ({ ok: true, behind: false, originMain: "x" }) });
    expect(got).toEqual({ status: "main-ahead" });
    expect(calls).toEqual([]);
  });
});

describe("PR uscita dalla merge queue senza essere unita: rimessa in coda", () => {
  const GREEN: RequeueState = { id: "PR_node7", headRefOid: H, mergeable: "MERGEABLE", requiredRed: [] };
  const ok = (name: string) => ({ id: 1, name, status: "completed", conclusion: "success" });
  /** #4327 / #4218: the group went red on a Setup Node that hung, the verdict job red behind it. */
  const RUNNERS: MergeGroupRun = { url: "https://gh/runs/50", sha: "g".repeat(40), jobs: [
    ok("gates"),
    { id: 61, name: "e2e (6)", status: "completed", conclusion: "failure", steps: [{ name: "Set up job", status: "completed", conclusion: "success" }, { name: "Setup Node (node-pty native bridge used by server tests)", status: "completed", conclusion: "failure" }] },
    { id: 62, name: "verdict", status: "completed", conclusion: "failure", steps: [{ name: "Red when a blocking job failed or was cancelled", status: "completed", conclusion: "failure" }] },
  ] };
  /** #4143: the group went red on the card's own gate, with a green head. */
  const OWN: MergeGroupRun = { url: "https://gh/runs/51", sha: "g".repeat(40), jobs: [
    { id: 71, name: "gates", status: "completed", conclusion: "failure", html_url: "https://gh/job/71", steps: [{ name: "Setup Node (plan of the PR)", status: "completed", conclusion: "success" }, { name: "check:demo", status: "completed", conclusion: "failure" }] },
    { id: 72, name: "e2e (3)", status: "completed", conclusion: "cancelled" },
    { id: 62, name: "verdict", status: "completed", conclusion: "failure", steps: [{ name: "Red when a blocking job failed or was cancelled", status: "completed", conclusion: "failure" }] },
  ] };
  /** A fake GitHub where the queue threw the card's pull request out `dequeues` times for this head, its group red as `group` says. */
  function dequeuedPort(calls: Calls, dequeues: number, state: RequeueState = GREEN, group: MergeGroupRun | null = RUNNERS): GithubPort {
    return queuePort(calls, {
      requeueState: async (_c, repo, pr) => { calls.push(["requeueState", repo, pr]); return { ok: true, value: state }; },
      mergeGroupRun: async (_c, repo, pr) => { calls.push(["mergeGroupRun", repo, pr]); return { ok: true, value: group }; },
      jobLogTail: async (_c, _r, id) => { calls.push(["log", id]); return { ok: true, value: "error: check:demo: 2 scenes out of date" }; },
      enqueuePullRequest: async (_c, id, head) => { calls.push(["enqueue", id, head]); return { ok: true, value: "enqueued" }; },
    }, () => ({ ...OPEN, dequeued: true, dequeues }));
  }

  test("(a) uscita, MERGEABLE, testa verde e gruppo rosso solo per i runner: rimessa in coda una volta, land non fallito", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 1), { fastForwardMain: ffNever });
    // Mutation (re-enqueue removed): the land fails as "left the merge queue" and nothing is enqueued.
    expect(got).toEqual({ status: "queued", pr: 7, requeued: { attempt: 1, max: 1, why: expect.stringContaining("Setup Node") } });
    expect(calls.filter((c) => c[0] === "enqueue")).toEqual([["enqueue", "PR_node7", H]]);
    // Never `gh pr merge` (enableAutoMerge), never a push.
    expect(calls.map((c) => c[0])).toEqual(["requeueState", "mergeGroupRun", "enqueue"]);
  });

  test("(a2) seconda uscita per la stessa testa: land fallito, nessun enqueue", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 2), { fastForwardMain: ffNever });
    // Mutation (limit back to 2): the second exit would be put back in the queue.
    expect(got).toEqual({ status: "failed", reason: expect.stringContaining("uscita dalla merge queue"), noLocalMerge: true });
    expect(calls.filter((c) => c[0] === "enqueue" || c[0] === "auto")).toEqual([]);
  });

  test("(real run) the jobs of run 50617962556: aggregators are not the card's, requeued once and only once", async () => {
    const real: MergeGroupRun = { url: "https://gh/runs/50617962556", sha: "g".repeat(40), jobs: sample.jobs as unknown as MergeGroupRun["jobs"] };
    expect(classifyMergeGroup(real.jobs).kind).toBe("infra");
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 1, GREEN, real), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "queued", pr: 7, requeued: { attempt: 1, max: 1, why: expect.any(String) } });
    expect(calls.filter((c) => c[0] === "enqueue")).toEqual([["enqueue", "PR_node7", H]]);
    // The same group after the second ejection of the head: not put back again.
    const again: Calls = [];
    const second = await landViaPullRequest(input, dequeuedPort(again, 2, GREEN, real), { fastForwardMain: ffNever });
    expect(second.status).toBe("failed");
    expect(again.filter((c) => c[0] === "enqueue")).toEqual([]);
    // A failed test in a leaf job of the same group stays the card's.
    const withTest: MergeGroupRun = { ...real, jobs: real.jobs.map((j) => j.name === "unit (2)" ? { ...j, steps: [{ name: "Run unit tests", status: "completed", conclusion: "failure" }] } : j) };
    expect(classifyMergeGroup(withTest.jobs).kind).toBe("own");
    const own: Calls = [];
    expect(await landViaPullRequest(input, dequeuedPort(own, 1, GREEN, withTest), { fastForwardMain: ffNever })).toMatchObject({ status: "failed", ownRed: true });
    expect(own.filter((c) => c[0] === "enqueue")).toEqual([]);
  });

  test("(own) testa verde ma gruppo rosso su un job della card: land fallito verso l'agente con job e log, nessun enqueue", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 1, GREEN, OWN), { fastForwardMain: ffNever });
    // Mutation (group not read, head green = requeue): #4143 would go back in the queue twice on its own red.
    expect(got).toEqual({ status: "failed", reason: expect.stringContaining("check:demo"), noLocalMerge: true, ownRed: true });
    const reason = (got as { reason: string }).reason;
    expect(reason).toContain("https://gh/job/71");
    expect(reason).toContain("2 scenes out of date");
    expect(calls.filter((c) => c[0] === "enqueue" || c[0] === "auto")).toEqual([]);
    expect(calls.filter((c) => c[0] === "log")).toEqual([["log", 71]]);
  });

  test("nessun run merge_group della PR: land fallito come prima, nessun enqueue", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 1, GREEN, null), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "failed", reason: expect.stringContaining("merge_group"), noLocalMerge: true });
    expect(calls.filter((c) => c[0] === "enqueue")).toEqual([]);
  });

  test("job del gruppo illeggibili: attesa, nessun enqueue", async () => {
    const calls: Calls = [];
    const port = dequeuedPort(calls, 1);
    port.mergeGroupRun = async () => ({ ok: false, error: "HTTP 502" });
    expect((await landViaPullRequest(input, port, { fastForwardMain: ffNever })).status).toBe("queue-unknown");
    expect(calls.filter((c) => c[0] === "enqueue")).toEqual([]);
  });

  test("(b) un controllo obbligatorio rosso sulla testa: land fallito, nessun enqueue", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 1, { ...GREEN, requiredRed: ["e2e (6)"] }), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "failed", reason: expect.stringContaining("e2e (6)"), noLocalMerge: true });
    expect(calls.filter((c) => c[0] === "enqueue" || c[0] === "auto")).toEqual([]);
  });

  test("(c) terza uscita per la stessa testa: land fallito, nessun enqueue", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 3), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "failed", reason: expect.stringContaining("uscita dalla merge queue"), noLocalMerge: true });
    expect(calls).toEqual([]);
  });

  test("non unibile (CONFLICTING): land fallito, nessun enqueue", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 1, { ...GREEN, mergeable: "CONFLICTING" }), { fastForwardMain: ffNever });
    expect(got.status).toBe("failed");
    expect(calls.filter((c) => c[0] === "enqueue")).toEqual([]);
  });

  test("unibilità ancora da calcolare (UNKNOWN): attesa, nessun enqueue", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, dequeuedPort(calls, 1, { ...GREEN, mergeable: "UNKNOWN" }), { fastForwardMain: ffNever });
    expect(got.status).toBe("queue-unknown");
    expect(calls.filter((c) => c[0] === "enqueue")).toEqual([]);
  });
});

describe("stato della coda sconosciuto (GitHub non risponde)", () => {
  test("(a) nessun valore noto: niente merge locale, niente push, card in attesa col motivo", async () => {
    resetMergeQueueCache();
    const calls: Calls = [];
    const port = queuePort(calls, { mergeQueue: (cwd, repo) => mergeQueueOn(cwd, repo, async () => null) });
    const got = await landViaPullRequest(input, port, { fastForwardMain: ffNever, mainIsBehindOrigin: async () => { throw new Error("old path taken"); } });
    // Mutation (error = off): the old path runs and mainIsBehindOrigin throws.
    expect(got).toEqual({ status: "queue-unknown", reason: expect.stringContaining("sconosciuto") });
    expect(calls).toEqual([]);
  });

  test("(b) errore dopo un «on», anche oltre la cache: si va in coda", async () => {
    let t = 0; let answer: boolean | null = true;
    const calls: Calls = [];
    const port = queuePort(calls, { mergeQueue: (cwd, repo) => mergeQueueOn(cwd, repo, async () => answer, () => t) });
    expect((await landViaPullRequest(input, port, { fastForwardMain: ffNever })).status).toBe("queued");
    answer = null; t += 60 * 60_000; calls.length = 0;
    const got = await landViaPullRequest(input, port, { fastForwardMain: ffNever, mainIsBehindOrigin: async () => { throw new Error("old path taken"); } });
    expect(got).toEqual({ status: "queued", pr: 7 });
    expect(calls.map((c) => c[0])).toEqual(["ready", "auto"]);
  });

  test("sweep: con stato sconosciuto nessun push di main", async () => {
    const r = await pushMainToOrigin("/tmp/none", async (_c, args) => {
      if (args[0] === "push") throw new Error("pushed");
      return { code: args[0] === "remote" || args[0] === "fetch" ? 0 : 1, stdout: "1\n", stderr: "" };
    }, "main", async () => "unknown");
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("sconosciuto") });
  });
});

describe("riavvio del server: lo stato si legge da GitHub", () => {
  test("(c) PR già MERGED: card unita, nessuna PR nuova, nessun push", async () => {
    const calls: Calls = [];
    const forwarded: string[] = [];
    const ff = async (_c: string, commit: string) => { forwarded.push(commit); return { ok: true as const }; };
    const got = await landViaPullRequest(input, queuePort(calls, {}, () => ({ ...OPEN, state: "MERGED", mergeCommit: M })), { fastForwardMain: ff });
    // Mutation (no GitHub read, open list only): the branch is pushed again and a new draft opened.
    expect(got).toEqual({ status: "merged", commit: M });
    expect(forwarded).toEqual([M]);
    expect(calls).toEqual([]);
  });

  test("(c2) PR MERGED con testa diversa che contiene il commit: unita, nessuna PR nuova", async () => {
    const calls: Calls = [];
    const port = queuePort(calls, { contains: async () => ({ ok: true, value: true }) }, () => ({ ...OPEN, state: "MERGED", mergeCommit: M, headRefOid: "z".repeat(40) }));
    expect(await landViaPullRequest(input, port, { fastForwardMain: async () => ({ ok: true }), fetchMerged: fetchOk })).toEqual({ status: "merged", commit: M });
    expect(calls).toEqual([]);
  });

  test("(d) PR OPEN uscita dalla coda: land fallito", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, queuePort(calls, {}, () => ({ ...OPEN, dequeued: true })), { fastForwardMain: ffNever });
    expect(got.status).toBe("failed");
    expect(calls).toEqual([]);
  });

  test("(e) PR ancora in coda: attesa", async () => {
    const calls: Calls = [];
    const got = await landViaPullRequest(input, queuePort(calls, {}, () => ({ ...OPEN, armed: true, dequeued: true })), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "queued", pr: 7 });
    expect(calls).toEqual([]);
  });

  test("GitHub non risponde sulla PR: attesa, nessun push né PR nuova", async () => {
    const calls: Calls = [];
    const port = queuePort(calls, { queueState: async () => ({ ok: false, error: "HTTP 502" }) });
    expect((await landViaPullRequest(input, port, { fastForwardMain: ffNever })).status).toBe("queue-unknown");
    expect(calls).toEqual([]);
  });
});

describe("riavvio senza GitHub: vale l'ultimo valore scritto su disco", () => {
  const down = (cwd: string, repo: string) => mergeQueueOn(cwd, repo, async () => null);

  test("(a) «off» persistito e query in errore: percorso vecchio, nessuna attesa", async () => {
    await mergeQueueOn("/", "o/r", async () => false);
    expect(disk["o/r"]?.on).toBe(false);
    resetMergeQueueCache();
    const calls: Calls = [];
    const port = queuePort(calls, {
      mergeQueue: down,
      openPullRequest: async () => ({ ok: true, value: { number: 7, url: "u", headRefOid: H, baseRefOid: "b".repeat(40) } }),
      pullRequestState: async () => ({ ok: true, value: { isDraft: false, merged: false, mergeCommit: null, checksGreen: true } }),
    });
    // Mutation (persisted answer not read): queue-unknown.
    expect(await landViaPullRequest(input, port, { mainIsBehindOrigin: async () => ({ ok: true, behind: false, originMain: "x" }) })).toEqual({ status: "main-ahead" });
  });

  test("(b) «on» persistito e query in errore: in coda", async () => {
    await mergeQueueOn("/", "o/r", async () => true);
    resetMergeQueueCache();
    const calls: Calls = [];
    const got = await landViaPullRequest(input, queuePort(calls, { mergeQueue: down }), { fastForwardMain: ffNever });
    expect(got).toEqual({ status: "queued", pr: 7 });
  });

  test("il valore persistito non salta la domanda: una risposta nuova lo sostituisce", async () => {
    disk = { "o/r": { on: true, at: 1 } };
    resetMergeQueueCache();
    expect(await mergeQueueOn("/", "o/r", async () => false, () => 5)).toBe("off");
    expect(disk["o/r"]).toEqual({ on: false, at: 5 });
  });
});

describe("PR MERGED con commit non ancora in locale", () => {
  const Z = "z".repeat(40);
  const merged = () => ({ ...OPEN, state: "MERGED" as const, mergeCommit: M, headRefOid: Z });

  test("(c) fetch chiamato prima del controllo, poi unita", async () => {
    let fetched = false;
    const calls: Calls = [];
    // contains answers only once the commits are local.
    const port = queuePort(calls, { contains: async () => (fetched ? { ok: true, value: true } : { ok: false, error: "bad object" }) }, merged);
    const got = await landViaPullRequest(input, port, { fastForwardMain: async () => ({ ok: true }), fetchMerged: async () => { fetched = true; return { ok: true }; } });
    // Mutation (no fetch): contains fails and the card waits forever as queue-unknown.
    expect(got).toEqual({ status: "merged", commit: M });
    expect(calls).toEqual([]);
  });

  test("(d) fetch in errore: attesa, non unita, nessuna PR nuova", async () => {
    const calls: Calls = [];
    const port = queuePort(calls, { contains: async () => ({ ok: true, value: true }) }, merged);
    const got = await landViaPullRequest(input, port, { fastForwardMain: ffNever, fetchMerged: async () => ({ ok: false, reason: "network" }) });
    expect(got).toEqual({ status: "queue-unknown", reason: expect.stringContaining("fetch") });
    expect(calls).toEqual([]);
  });

  test("(e) commit nuovi dopo il merge: non marcati uniti, vanno su una PR nuova", async () => {
    const calls: Calls = [];
    const port = queuePort(calls, { contains: async () => ({ ok: true, value: false }) }, merged);
    const got = await landViaPullRequest(input, port, { fastForwardMain: ffNever, fetchMerged: fetchOk });
    expect(got).toEqual({ status: "queued", pr: 8 });
    expect(calls.map((c) => c[0])).toEqual(["push", "draft", "ready", "auto"]);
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
  test("una risposta vale qualche minuto; un errore non è mai «off»", async () => {
    let t = 0; let asked = 0; let answer: boolean | null = null;
    const q = async () => { asked++; return answer; };
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe("unknown");
    answer = true;
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe("on");
    answer = false; t += 60_000;
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe("on");
    t += 5 * 60_000;
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe("off");
    answer = null; t += 60 * 60_000;
    expect(await mergeQueueOn("/", "o/r", q, () => t)).toBe("off");
    expect(asked).toBe(4);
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
  const on = async () => "on" as const;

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
