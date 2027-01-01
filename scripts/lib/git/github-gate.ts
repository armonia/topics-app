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

