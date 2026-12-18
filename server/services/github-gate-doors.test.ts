/**
 * EVERY door of the server towards GitHub waits in the one queue of github-gate.ts,
 * not only `spawnCapped`: `runBounded` (so every `runGit`: land, branch-on-origin,
 * finished branches, tasks-deploy, release-deploy, nodes), the network git of the
 * files route, revisione-pr, and the HTTP `fetch` to api.github.com
 * (dependency-audit-alert, github-profile).
 *
 * @covers KANBAN-145
 *
 * The behaviour is measured on the real doors with a fake `git`/`gh` on PATH that
 * logs when it started; the static half fails when a new file launches `gh`, a
 * remote git subcommand or a fetch to api.github.com without going through them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { runBounded } from "../lib/bounded-spawn";
import { runGit } from "../lib/run-git";
import { profiloGitHub } from "../lib/github-profile";
import { githubFetch, isNetworkRemote, reachesGithub, resetGithubGate } from "./github-gate";

/** No window holds more calls than the bucket allows: burst + rate x window. */
function maxExcess(times: number[], rate: number, burst: number): number {
  const s = [...times].sort((a, b) => a - b);
  let worst = -Infinity;
  for (let i = 0; i < s.length; i++) {
    for (let j = i; j < s.length; j++) worst = Math.max(worst, j - i + 1 - (burst + (rate * (s[j]! - s[i]!)) / 1000));
  }
  return worst;
}

const ENV_KEYS = ["PATH", "GH_LOG", "TOPICS_GITHUB_RATE", "TOPICS_GITHUB_BURST"] as const;
let saved: Record<string, string | undefined> = {};
let dir = "";
let log = "";

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "github-gate-doors-"));
  log = join(dir, "calls.log");
  // One fake for both binaries: logs its name, its argv and when it started.
  const fake = `#!/bin/sh\nprintf '%s %s %s\\n' "$(date +%s%3N)" "$(basename "$0")" "$*" >> "$GH_LOG"\n`;
  for (const bin of ["gh", "git"]) { writeFileSync(join(dir, bin), fake); chmodSync(join(dir, bin), 0o755); }
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
  process.env.GH_LOG = log;
  process.env.TOPICS_GITHUB_RATE = "20";
  process.env.TOPICS_GITHUB_BURST = "3";
  resetGithubGate();
});

afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  resetGithubGate();
  rmSync(dir, { recursive: true, force: true });
});

const starts = (bin: string) => readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
  .map((l) => l.split(" ")).filter((p) => p[1] === bin).map((p) => Number(p[0]));
// Bun looks a binary up in the PATH it started with unless the call carries its own env:
// every call below passes one, so the fake `gh`/`git` first in PATH is the one launched.

describe("runBounded and runGit wait in the GitHub queue", () => {
  test("50 `gh` calls through runBounded leave at the configured pace, and all of them arrive", async () => {
    const t0 = Date.now();
    const rs = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      runBounded(["gh", "api", `repos/o/r/actions/runs/${i}`], { cwd: dir, timeoutMs: 10_000, env: { ...process.env } })));
    expect(rs.every((r) => r.exitCode === 0)).toBe(true);
    const t = starts("gh");
    expect(t.length).toBe(50);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(((50 - 3) / 20) * 1000 - 50);
    expect(maxExcess(t, 20, 3)).toBeLessThanOrEqual(2);
  }, 30_000);

  test("runGit to a network remote is paced; to a local path it is not", async () => {
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 12 }, (_, i) =>
      runGit(dir, ["ls-remote", "https://github.com/o/r.git", `refs/heads/b${i}`], { timeoutMs: 10_000, env: {} })));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(((12 - 3) / 20) * 1000 - 50);
    expect(maxExcess(starts("git"), 20, 3)).toBeLessThanOrEqual(2);

    rmSync(log, { force: true });
    process.env.TOPICS_GITHUB_RATE = "0.1"; // one every ten seconds: a paced call would never fit the test
    resetGithubGate();
    const t1 = Date.now();
    await Promise.all(Array.from({ length: 12 }, () => runGit(dir, ["fetch", join(dir, "carried.bundle"), "main"], { timeoutMs: 10_000, env: {} })));
    expect(starts("git").length).toBe(12);
    expect(Date.now() - t1).toBeLessThan(5_000);
  }, 30_000);
});

describe("the HTTP calls to api.github.com wait in the same queue", () => {
  test("githubFetch: 10 requests asked together leave at the configured pace", async () => {
    const at: number[] = [];
    const f = (async () => { at.push(Date.now()); return new Response("{}"); }) as unknown as typeof fetch;
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 10 }, () => githubFetch("https://api.github.com/x", {}, f)));
    expect(at.length).toBe(10);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(((10 - 3) / 20) * 1000 - 50);
    expect(maxExcess(at, 20, 3)).toBeLessThanOrEqual(1);
  });

  test("the GitHub profile goes through the queue", async () => {
    process.env.TOPICS_GITHUB_RATE = "0.1";
    process.env.TOPICS_GITHUB_BURST = "1";
    resetGithubGate();
    const db = new Database(":memory:");
    db.run(`CREATE TABLE github_profiles (login TEXT PRIMARY KEY, name TEXT, avatar_url TEXT, html_url TEXT, bio TEXT, company TEXT,
      location TEXT, blog TEXT, twitter_username TEXT, public_repos INTEGER, followers INTEGER, fetched_at INTEGER, failed_at INTEGER, status INTEGER)`);
    let calls = 0;
    const f = (async () => { calls++; return new Response(JSON.stringify({ login: "a" })); }) as unknown as typeof fetch;
    await githubFetch("https://api.github.com/warmup", {}, f); // takes the only token
    const pending = profiloGitHub(db, "someone", { fetch: f });
    await Bun.sleep(100);
    expect(calls).toBe(1); // the profile is waiting for its turn, not on the network
    void pending;
  });
});

describe("which calls count as GitHub traffic", () => {
  test("network URLs yes, paths and bundles no", async () => {
    expect(isNetworkRemote("https://github.com/o/r.git")).toBe(true);
    expect(isNetworkRemote("git@github.com:o/r.git")).toBe(true);
    expect(isNetworkRemote("ssh://git@host/r")).toBe(true);
    expect(isNetworkRemote("/tmp/origin.git")).toBe(false);
    expect(isNetworkRemote("file:///tmp/o.git")).toBe(false);
    expect(isNetworkRemote("../o.git")).toBe(false);
    expect(isNetworkRemote("C:\\repo\\o.git")).toBe(false);
    expect(await reachesGithub(["gh", "auth", "status"])).toBe(true);
    expect(await reachesGithub(["git", "fetch", "/tmp/x.bundle", "main"])).toBe(false);
    expect(await reachesGithub(["git", "clone", "--bare", "https://github.com/o/r.git", "/tmp/c"])).toBe(true);
    expect(await reachesGithub(["git", "status"])).toBe(false);
  });

  test("a remote name is judged by the URL in the repository's config, worktrees included", async () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(repo, ".git", "config"),
      `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${join(dir, "origin.git")}\n[remote "hub"]\n\turl = git@github.com:o/r.git\n`);
    writeFileSync(join(repo, ".git", "worktrees", "wt", "commondir"), "../..\n");
    const wt = join(dir, "wt");
    mkdirSync(join(wt, "sub"), { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`);
    expect(await reachesGithub(["git", "-C", repo, "fetch", "origin", "main"])).toBe(false);
    expect(await reachesGithub(["git", "-C", repo, "push", "hub", "x"])).toBe(true);
    expect(await reachesGithub(["git", "fetch", "--no-tags", "origin"], join(wt, "sub"))).toBe(false);
    expect(await reachesGithub(["git", "ls-remote", "hub"], wt)).toBe(true);
    // Unknown remote, or no repository at all: counted as network, the safe side.
    expect(await reachesGithub(["git", "-C", repo, "fetch", "nowhere"])).toBe(true);
  });
});

/**
 * THE STATIC HALF. A raw launcher (`spawn`, `execFile`, `Bun.spawn`, `spawnBounded`,
 * `spawnSync`) with a literal `gh` or a literal remote git subcommand, or a bare
 * `fetch` of api.github.com, outside the doors: a call that skips the queue.
 */
describe("no server code reaches GitHub around the doors", () => {
  const ROOT = join(import.meta.dir, "..");
  const DOORS = new Set(["services/github-gate.ts"]);
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) { if (e !== "node_modules") walk(p); continue; }
      if (/\.tsx?$/.test(e) && !/\.(test|spec)\.tsx?$|fixture|harness/.test(e)) files.push(p);
    }
  };
  walk(ROOT);

  const RAW = /\b(?:Bun\.spawnSync|Bun\.spawn|spawnSync|execFileSync|execFile|spawnBounded|nodeSpawn|spawn)\(\s*\[?\s*/;
  const REMOTE_GIT = /"git",\s*(?:"-C",\s*[^,]+,\s*)?"(?:push|fetch|pull|ls-remote|clone)"/;

  test("no raw launch of gh or of a remote git subcommand", () => {
    const bad: string[] = [];
    for (const p of files) {
      const rel = relative(ROOT, p);
      if (DOORS.has(rel)) continue;
      readFileSync(p, "utf8").split("\n").forEach((line, i) => {
        const m = line.match(RAW);
        if (!m) return;
        const after = line.slice(m.index! + m[0].length);
        if (/^"gh"/.test(after) || REMOTE_GIT.test(after)) bad.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(bad).toEqual([]);
  });

  test("api.github.com is fetched only through githubFetch", () => {
    const bad: string[] = [];
    for (const p of files) {
      const rel = relative(ROOT, p);
      if (DOORS.has(rel)) continue;
      const src = readFileSync(p, "utf8");
      if (!/https:\/\/api\.github\.com/.test(src)) continue;
      if (!/\bgithubFetch\(/.test(src) || /\bfetch\(\s*`https:\/\/api\.github\.com/.test(src)) bad.push(rel);
    }
    expect(bad).toEqual([]);
  });

  test("each door awaits its turn before it launches", () => {
    const door = (rel: string, start: RegExp) => {
      const src = readFileSync(join(ROOT, rel), "utf8");
      const at = src.search(start);
      expect(at).toBeGreaterThanOrEqual(0);
      return src.slice(at, at + 900);
    };
    expect(door("lib/bounded-spawn.ts", /export async function runBounded\(/)).toContain("await awaitGithubTurn(argv, opts.cwd)");
    expect(door("services/ci-evidence.ts", /export async function spawnCapped\(/)).toContain("await awaitGithubTurn(argv, cwd)");
    expect(door("services/revisione-pr.ts", /async function run\(file: string/)).toContain("await awaitGithubTurn(");
    expect(door("routes/files.ts", /async function runNetworkGit\(/)).toContain("await awaitGithubTurn(args, cwd)");
    const run = readFileSync(join(ROOT, "lib/run-git.ts"), "utf8");
    expect(run).toContain("await runBounded([\"git\", \"-C\", cwd, ...args]");
  });
});
