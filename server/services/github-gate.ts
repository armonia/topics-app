/**
 * ONE DOOR, ONE PACE, FOR EVERY GITHUB CALL OF THE SERVER.
 *
 * 18/12/2026 11:15:49: the home router's IDS blocked the pair Mac ->
 * api.github.com for an hour, right after a burst of 28 `gh run cancel`
 * fired back to back from the Mac (`gh` named as the culprit in the router
 * log). From 11:15 to 12:13 no land, no pull request and no check went out:
 * at 12:02 zero cards were working with ten ready. Every `gh` process and
 * every `git push`/`fetch` opens a fresh connection, and nothing spaced them.
 *
 * So every call `spawnCapped` recognises as GitHub traffic (`isGithubCall`)
 * waits here first: a token bucket with a FIFO queue. At most `burst` calls
 * leave at once, then one every `1 / rate` seconds; nothing is dropped, the
 * queue only delays. The wait happens before the call's own timeout starts,
 * so a queued call is never killed for having queued.
 *
 * Bulk operations (many cancellations at once) can leave from another
 * machine instead (`runGithubBulk`): with `TOPICS_GITHUB_BULK_REMOTE` set to a
 * command prefix (for example `["ssh","my-node"]`), the whole batch runs there
 * as ONE invocation, paced on that side, and the Mac opens a single connection
 * to the node instead of N to GitHub. Nothing is wired to a host: no prefix,
 * no remote, and the batch runs locally through the same bucket.
 *
 * Configuration (read when the gate is first used; `resetGithubGate` re-reads):
 *   TOPICS_GITHUB_RATE              calls per second, default 1
 *   TOPICS_GITHUB_BURST             calls allowed at once, default 3
 *   TOPICS_GITHUB_QUEUE_MAX         calls allowed to wait, default 500 (beyond it a call fails)
 *   TOPICS_GITHUB_BULK_REMOTE       command prefix, JSON array or space separated; unset = local
 *   TOPICS_GITHUB_BULK_MIN          a batch this large or larger goes remote, default 5
 */

import { spawn as nodeSpawn } from "node:child_process";

export const GITHUB_RATE_DEFAULT = 1;
export const GITHUB_BURST_DEFAULT = 3;
export const GITHUB_BULK_MIN_DEFAULT = 5;

export type RateGateClock = {
  now: () => number;
  /** Calls `fn` after `ms`; the real one is `setTimeout`, unref'd so a queued call never keeps a test alive. */
  later: (fn: () => void, ms: number) => void;
};

const realClock: RateGateClock = {
  now: () => Date.now(),
  later: (fn, ms) => { setTimeout(fn, ms).unref?.(); },
};

export type GateLane = "high" | "bulk";

export const GITHUB_QUEUE_MAX_DEFAULT = 500;
/** Exit code of a call refused because the queue is full (EX_TEMPFAIL: transient, retry later). */
export const GITHUB_QUEUE_FULL_CODE = 75;

export type RateGate = {
  /**
   * Resolves when the caller may make one call. FIFO inside a lane; the "high" lane (land, pull
   * requests, checks) always leaves before the "bulk" lane (mass cancellations). Rejects when the
   * queue holds `maxQueue` calls: the queue has a ceiling, it never grows without bound.
   */
  acquire(lane?: GateLane): Promise<void>;
  /** Calls waiting right now. */
  queued(): number;
  readonly rate: number;
  readonly burst: number;
};

/** A token bucket: `burst` tokens, refilled at `rate` per second, handed out strictly in order. */
export function createRateGate(opts: { rate: number; burst: number; maxQueue?: number; clock?: RateGateClock }): RateGate {
  const rate = opts.rate > 0 && Number.isFinite(opts.rate) ? opts.rate : GITHUB_RATE_DEFAULT;
  const burst = opts.burst >= 1 && Number.isFinite(opts.burst) ? Math.floor(opts.burst) : GITHUB_BURST_DEFAULT;
  const clock = opts.clock ?? realClock;
  let tokens = burst;
  let last = clock.now();
  let timerSet = false;
  const maxQueue = opts.maxQueue && opts.maxQueue >= 1 ? Math.floor(opts.maxQueue) : GITHUB_QUEUE_MAX_DEFAULT;
  const high: Array<() => void> = [];
  const bulk: Array<() => void> = [];
  const pending = () => high.length + bulk.length;

  const refill = () => {
    const t = clock.now();
    tokens = Math.min(burst, tokens + ((t - last) / 1000) * rate);
    last = t;
  };

  const pump = () => {
    refill();
    while (pending() > 0 && tokens >= 1) {
      tokens -= 1;
      (high.length > 0 ? high : bulk).shift()!();
    }
    if (pending() > 0 && !timerSet) {
      timerSet = true;
      const ms = Math.max(1, Math.ceil(((1 - tokens) / rate) * 1000));
      clock.later(() => { timerSet = false; pump(); }, ms);
    }
  };

  return {
    rate,
    burst,
    queued: () => pending(),
    acquire: (lane = "high") => new Promise<void>((resolve, reject) => {
      if (pending() >= maxQueue) { reject(new Error(`github queue full (${maxQueue} calls waiting)`)); return; }
      (lane === "bulk" ? bulk : high).push(resolve);
      pump();
    }),
  };
}

const num = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
};

export type GithubGateConfig = { rate: number; burst: number; maxQueue: number; bulkRemote: string[] | null; bulkMin: number };

/** The gate's configuration from the environment; every value has a prudent default and no host is assumed. */
export function githubGateConfig(env: Record<string, string | undefined> = process.env): GithubGateConfig {
  return {
    rate: num(env.TOPICS_GITHUB_RATE, GITHUB_RATE_DEFAULT),
    burst: Math.floor(num(env.TOPICS_GITHUB_BURST, GITHUB_BURST_DEFAULT)) || GITHUB_BURST_DEFAULT,
    maxQueue: Math.floor(num(env.TOPICS_GITHUB_QUEUE_MAX, GITHUB_QUEUE_MAX_DEFAULT)) || GITHUB_QUEUE_MAX_DEFAULT,
    bulkRemote: parsePrefix(env.TOPICS_GITHUB_BULK_REMOTE),
    bulkMin: Math.floor(num(env.TOPICS_GITHUB_BULK_MIN, GITHUB_BULK_MIN_DEFAULT)) || GITHUB_BULK_MIN_DEFAULT,
  };
}

/** `["ssh","node"]` or `ssh node`: an argv prefix, never a shell string. Empty = no remote. */
export function parsePrefix(raw: string | undefined): string[] | null {
  const text = raw?.trim();
  if (!text) return null;
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((p) => typeof p === "string" && p !== "")) return parsed as string[];
    } catch { /* fall through: not a usable prefix */ }
    return null;
  }
  const parts = text.split(/\s+/).filter(Boolean);
  return parts.length > 0 ? parts : null;
}

let gate: RateGate | null = null;

/** The server's one gate, built on first use from the environment. */
export function githubGate(): RateGate {
  if (!gate) {
    const c = githubGateConfig();
    gate = createRateGate({ rate: c.rate, burst: c.burst, maxQueue: c.maxQueue });
  }
  return gate;
}

/** @internal Test seam: drops the gate so the next call re-reads the configuration. */
export function resetGithubGate(): void { gate = null; }

/** git subcommands that talk to the remote: they open a connection to GitHub like `gh` does. */
const GIT_NETWORK = new Set(["push", "fetch", "pull", "ls-remote", "clone"]);
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree"]);

/** True for a call that reaches GitHub over the network: any `gh`, and git's remote subcommands. */
export function isGithubCall(argv: readonly string[]): boolean {
  const bin = (argv[0] ?? "").split(/[\\/]/).pop() ?? "";
  if (bin === "gh" || bin === "gh.exe") return true;
  if (bin !== "git" && bin !== "git.exe") return false;
  // Global options before the subcommand; these four take a value (`git -C <dir> fetch`).
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (GIT_VALUED.has(a)) { i++; continue; }
    if (a.startsWith("-")) continue;
    return GIT_NETWORK.has(a);
  }
  return false;
}

/** POSIX single-quoting: the remote side gets each argument back verbatim. */
export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export const BULK_MARK = "__topics_github_bulk__";

/** The script the remote runs from stdin: each call, its exit code on a marked line, then a pause at the configured rate. */
export function bulkScript(calls: readonly (readonly string[])[], rate: number): string {
  const pause = (1 / rate).toFixed(3);
  const lines = calls.map((argv, i) =>
    `${argv.map(shellQuote).join(" ")} </dev/null; echo "${BULK_MARK} ${i} $?"${i < calls.length - 1 ? `; sleep ${pause}` : ""}`);
  return `${lines.join("\n")}\n`;
}

/** Exit code of each call, from the marked lines of the remote's output; a missing line is `null`. */
export function parseBulkOutput(out: string, count: number): Array<number | null> {
  const codes: Array<number | null> = new Array(count).fill(null);
  const re = new RegExp(`^${BULK_MARK} (\\d+) (\\d+)\\s*$`, "gm");
  for (const m of out.matchAll(re)) {
    const i = Number(m[1]);
    if (i >= 0 && i < count) codes[i] = Number(m[2]);
  }
  return codes;
}

export type BulkSpawned = { code: number; out: string; err: string };
/** A local call: the server's `spawnCapped`, which waits on the gate for every GitHub call. */
export type LocalSpawn = (argv: string[], cwd: string) => Promise<BulkSpawned>;
/** The one invocation of the remote command, with the batch's script on stdin. */
export type RemoteSpawn = (argv: string[], cwd: string, input: string, capMs: number) => Promise<BulkSpawned>;
export type BulkResult = { via: "remote" | "local"; results: BulkSpawned[] };

/** Per remote call, on top of the pacing, so a batch of N never times out as if it were one call. */
const BULK_PER_CALL_MS = 30_000;

/**
 * The remote command, spawned with the script on stdin. It reaches the node, not
 * GitHub, so it does not wait on the gate; killed at `capMs` like any capped call.
 */
export const spawnRemote: RemoteSpawn = (argv, cwd, input, capMs) => new Promise((resolve) => {
  let out = "";
  let err = "";
  let done = false;
  const finish = (r: BulkSpawned) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
  let child: ReturnType<typeof nodeSpawn>;
  try {
    child = nodeSpawn(argv[0]!, argv.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
  } catch (e) {
    finish({ code: 127, out: "", err: e instanceof Error ? e.message : String(e) });
    return;
  }
  const timer = setTimeout(() => {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    finish({ code: 137, out, err: `${err}\nkilled after ${Math.round(capMs / 1000)} s`.trim() });
  }, capMs);
  child.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr?.on("data", (d: Buffer) => { err += d.toString(); });
  child.stdin?.on("error", () => { /* exited before reading it all: its code says why */ });
  child.stdin?.end(input);
  child.on("error", (e) => finish({ code: 127, out, err: e.message }));
  child.on("close", (code, signal) => finish({ code: code ?? (signal ? 137 : 1), out, err }));
});

/**
 * Runs a batch of GitHub calls. Large enough and with a remote configured, the
 * whole batch leaves from that machine in one invocation; a call the remote
 * did not report on (connection dropped, remote down) runs locally afterwards,
 * through the gate. Otherwise every call runs locally, through the gate.
 */
export async function runGithubBulk(
  calls: readonly (readonly string[])[],
  cwd: string,
  local: LocalSpawn,
  config: GithubGateConfig = githubGateConfig(),
  remote: RemoteSpawn = spawnRemote,
): Promise<BulkResult> {
  const results: BulkSpawned[] = new Array(calls.length);
  let via: BulkResult["via"] = "local";
  const pending: number[] = [];
  if (config.bulkRemote && calls.length >= config.bulkMin) {
    via = "remote";
    const capMs = calls.length * (BULK_PER_CALL_MS + Math.ceil(1000 / config.rate));
    const r = await remote([...config.bulkRemote, "sh", "-s"], cwd, bulkScript(calls, config.rate), capMs);
    parseBulkOutput(r.out, calls.length).forEach((code, i) => {
      if (code === null) pending.push(i);
      else results[i] = { code, out: "", err: code === 0 ? "" : `remote ${calls[i]!.slice(0, 3).join(" ")} exited ${code}: ${r.err.trim().slice(0, 200)}` };
    });
  } else {
    calls.forEach((_, i) => pending.push(i));
  }
  await Promise.all(pending.map(async (i) => { results[i] = await local([...calls[i]!], cwd); }));
  return { via, results };
}

/** `gh run cancel` for every id as one bulk operation; each result carries its argv for the error message. */
export async function cancelRunsInBulk(
  repo: string, runIds: readonly number[], cwd: string, local: LocalSpawn,
): Promise<Array<BulkSpawned & { argv: string[] }>> {
  const calls = runIds.map((id) => ["gh", "run", "cancel", String(id), "--repo", repo]);
  const { results } = await runGithubBulk(calls, cwd, local);
  return results.map((r, i) => ({ ...r, argv: calls[i]! }));
}

/** The lane a call waits in: mass cancellations are "bulk", everything else (land, PR, checks) is "high". */
export function githubLane(argv: readonly string[]): GateLane {
  return argv[0] === "gh" && argv[1] === "run" && argv[2] === "cancel" ? "bulk" : "high";
}
