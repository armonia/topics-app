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
 * So every server call that reaches GitHub waits here first (`awaitGithubTurn`
 * for processes, `githubFetch` for HTTP): a token bucket with a FIFO queue. At most `burst` calls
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
 *   TOPICS_GITHUB_BULK_REMOTE       command prefix, JSON array or space separated; unset = local
 *   TOPICS_GITHUB_BULK_MIN          a batch this large or larger goes remote, default 5
 */

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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

export type RateGate = {
  /** Resolves when the caller may make one call. FIFO: calls leave in the order they asked. */
  acquire(): Promise<void>;
  /** Calls waiting right now. */
  queued(): number;
  readonly rate: number;
  readonly burst: number;
};

/** A token bucket: `burst` tokens, refilled at `rate` per second, handed out strictly in order. */
export function createRateGate(opts: { rate: number; burst: number; clock?: RateGateClock }): RateGate {
  const rate = opts.rate > 0 && Number.isFinite(opts.rate) ? opts.rate : GITHUB_RATE_DEFAULT;
  const burst = opts.burst >= 1 && Number.isFinite(opts.burst) ? Math.floor(opts.burst) : GITHUB_BURST_DEFAULT;
  const clock = opts.clock ?? realClock;
  let tokens = burst;
  let last = clock.now();
  let timerSet = false;
  const waiting: Array<() => void> = [];

  const refill = () => {
    const t = clock.now();
    tokens = Math.min(burst, tokens + ((t - last) / 1000) * rate);
    last = t;
  };

  const pump = () => {
    refill();
    while (waiting.length > 0 && tokens >= 1) {
      tokens -= 1;
      waiting.shift()!();
    }
    if (waiting.length > 0 && !timerSet) {
      timerSet = true;
      const ms = Math.max(1, Math.ceil(((1 - tokens) / rate) * 1000));
      clock.later(() => { timerSet = false; pump(); }, ms);
    }
  };

  return {
    rate,
    burst,
    queued: () => waiting.length,
    acquire: () => new Promise<void>((resolve) => { waiting.push(resolve); pump(); }),
  };
}

const num = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
};

export type GithubGateConfig = { rate: number; burst: number; bulkRemote: string[] | null; bulkMin: number };

/** The gate's configuration from the environment; every value has a prudent default and no host is assumed. */
export function githubGateConfig(env: Record<string, string | undefined> = process.env): GithubGateConfig {
  return {
    rate: num(env.TOPICS_GITHUB_RATE, GITHUB_RATE_DEFAULT),
    burst: Math.floor(num(env.TOPICS_GITHUB_BURST, GITHUB_BURST_DEFAULT)) || GITHUB_BURST_DEFAULT,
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
    gate = createRateGate({ rate: c.rate, burst: c.burst });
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

/** Where a git call runs (`-C <dir>`, else the spawn's `cwd`) and the remote it names (default `origin`). */
function gitTarget(argv: readonly string[], cwd: string | undefined): { dir: string | undefined; sub: string; remote: string } {
  let dir = cwd;
  let i = 1;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-C") { dir = argv[++i]; continue; }
    if (GIT_VALUED.has(a)) { i++; continue; }
    if (!a.startsWith("-")) break;
  }
  const sub = argv[i] ?? "";
  const rest = argv.slice(i + 1);
  const remote = rest.find((a) => !a.startsWith("-") && a !== "--") ?? "origin";
  return { dir, sub, remote };
}

/** A URL or path that names a machine over the network: `https://`, `ssh://`, `git@host:path`. A filesystem path or `file://` is local. */
export function isNetworkRemote(url: string): boolean {
  const u = url.trim();
  if (u === "" || u.startsWith("/") || u.startsWith(".") || u.startsWith("~") || /^[A-Za-z]:[\\/]/.test(u)) return false;
  const scheme = u.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase();
  if (scheme) return scheme !== "file";
  return /^[^/\s]+:/.test(u); // scp-like `host:path` / `user@host:path`
}

/** The `config` file of the repository that holds `dir`: plain, worktree (`.git` file + `commondir`) or bare. */
function gitConfigPath(dir: string): string | null {
  for (let d = resolve(dir), i = 0; i < 64; i++) {
    const dotGit = join(d, ".git");
    try {
      if (statSync(dotGit).isDirectory()) return join(dotGit, "config");
      const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
      if (pointer) {
        const g = resolve(d, pointer);
        const common = existsSync(join(g, "commondir")) ? resolve(g, readFileSync(join(g, "commondir"), "utf8").trim()) : g;
        return join(common, "config");
      }
    } catch { /* no .git here */ }
    if (existsSync(join(d, "HEAD")) && existsSync(join(d, "config")) && existsSync(join(d, "objects"))) return join(d, "config");
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/**
 * The URL a remote name stands for in `dir`, read from the repository's config
 * file: no process, so a git that hangs cannot make the lookup hang too.
 */
function remoteUrl(dir: string | undefined, name: string): string | null {
  const path = gitConfigPath(dir ?? process.cwd());
  if (!path) return null;
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  let inSection = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const head = line.match(/^\[\s*remote\s+"(.*)"\s*\]$/i);
    if (line.startsWith("[")) { inSection = head?.[1] === name; continue; }
    const url = inSection ? line.match(/^url\s*=\s*(.*)$/i)?.[1] : undefined;
    if (url !== undefined) return url.replace(/^"(.*)"$/, "$1").trim() || null;
  }
  return null;
}

/**
 * True when the call will open a connection to GitHub (or any network remote):
 * every `gh`; a git remote subcommand whose remote is a network URL. A git
 * fetch from a bundle file or a remote that is a local path (the repositories
 * of the tests, a node's carried bundle) does not wait. A remote whose URL
 * cannot be read counts as network: waiting is the safe side.
 */
export async function reachesGithub(argv: readonly string[], cwd?: string): Promise<boolean> {
  if (!isGithubCall(argv)) return false;
  const bin = (argv[0] ?? "").split(/[\\/]/).pop() ?? "";
  if (bin === "gh" || bin === "gh.exe") return true;
  const { dir, sub, remote } = gitTarget(argv, cwd);
  if (sub === "clone") return isNetworkRemote(remote);
  if (remote.includes("/") || remote.includes(":") || remote.startsWith(".") || remote.startsWith("~")) return isNetworkRemote(remote);
  const url = remoteUrl(dir, remote);
  return url === null || isNetworkRemote(url);
}

/**
 * THE DOOR: every server process that may talk to GitHub awaits this before it
 * starts (`spawnCapped`, `runBounded` and so every `runGit`, revisione-pr,
 * the network git of the files route). Resolves at once for a local call.
 */
export async function awaitGithubTurn(argv: readonly string[], cwd?: string): Promise<void> {
  if (await reachesGithub(argv, cwd)) await githubGate().acquire();
}

/**
 * `fetch` towards api.github.com through the same queue as the processes. The
 * deadline (`timeoutMs`) starts once the turn has come, like a process's cap.
 */
export async function githubFetch(url: string, init: RequestInit & { timeoutMs?: number } = {}, f: typeof fetch = fetch): Promise<Response> {
  const { timeoutMs, ...rest } = init;
  await githubGate().acquire();
  return f(url, timeoutMs === undefined ? rest : { ...rest, signal: AbortSignal.timeout(timeoutMs) });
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
