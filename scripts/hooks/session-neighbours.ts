#!/usr/bin/env bun
/**
 * Reference `session-start` hook: tells a new session which other interactive
 * sessions worked in the same repository in the last minutes, so the two agree
 * on who touches what before either does.
 *
 * Off by default: Topics runs nothing until `hooks.json` declares it:
 *
 *   { "hooks": [{ "event": "session-start",
 *       "cmd": "bun run /path/to/scripts/hooks/session-neighbours.ts", "timeoutMs": 5000 }] }
 *
 * Reads session transcripts (JSONL, one folder per project) from
 * `NEIGHBOURS_PROJECTS_DIR` (default `~/.claude/projects`). Stdin is the hook
 * payload (`session_id`, `cwd`); stdout is `hookSpecificOutput.additionalContext`,
 * or nothing when there are no neighbours. It never fails a session start.
 * Tunables: `NEIGHBOURS_WINDOW_MIN` (20), `NEIGHBOURS_MAX_SHOWN` (6),
 * `NEIGHBOURS_ENTRYPOINTS` (comma list, default `claude-desktop,cli`).
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";

const TAIL_BYTES = 131_072;

export interface NeighbourConfig {
  projectsDir: string;
  windowMin: number;
  maxShown: number;
  entrypoints: string[];
  home: string;
  now: number;
}

interface Info {
  entrypoint?: string;
  cwd?: string;
  branch?: string;
  prompt?: string;
  promptKind: "last request" | "first request";
  title?: string;
}

function tailEntries(path: string): Array<Record<string, any>> {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const out: Array<Record<string, any>> = [];
    for (const line of buf.toString("utf8").split("\n").reverse()) {
      try { out.push(JSON.parse(line)); } catch { /* partial or foreign line */ }
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

/** The text of a real user request, or undefined (tool results, system notices). */
function promptOf(entry: Record<string, any>): string | undefined {
  if (entry.type !== "user" || entry.isMeta) return undefined;
  const c = entry.message?.content;
  const text: string | undefined = typeof c === "string" ? c : (c ?? []).find((b: any) => b?.type === "text")?.text;
  if (!text || text.trimStart().startsWith("<")) return undefined;
  return text.split(/\s+/).filter(Boolean).join(" ").slice(0, 90);
}

function describe(path: string, sid: string, cfg: NeighbourConfig): Info {
  const info: Info = { promptKind: "last request" };
  for (const e of tailEntries(path)) {
    info.entrypoint ??= e.entrypoint || undefined;
    info.cwd ??= e.cwd || undefined;
    info.branch ??= e.gitBranch || undefined;
    info.prompt ??= promptOf(e);
    if (info.entrypoint && info.cwd && info.branch && info.prompt) break;
  }
  // A long autonomous turn fills the tail with tool calls: then the first request is the best label.
  if (!info.prompt) {
    for (const line of readFileSync(path, "utf8").split("\n").slice(0, 400)) {
      try { info.prompt = promptOf(JSON.parse(line)); } catch { continue; }
      if (info.prompt) { info.promptKind = "first request"; break; }
    }
  }
  for (const dir of safeReaddir(cfg.projectsDir)) {
    const t = join(cfg.projectsDir, dir, sid, "custom-title.json");
    if (!existsSync(t)) continue;
    try { info.title = JSON.parse(readFileSync(t, "utf8")).customTitle; break; } catch { continue; }
  }
  return info;
}

function safeReaddir(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

/** The repo key: the shared git dir, equal for a checkout and its worktrees. */
const repoCache = new Map<string, string>();
function repoOf(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const cached = repoCache.get(cwd);
  if (cached) return cached;
  const out = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 2000 });
  const raw = out.status === 0 ? out.stdout.trim() : cwd;
  let key = raw;
  try { key = realpathSync(raw); } catch { /* a folder that is gone keeps its raw path */ }
  repoCache.set(cwd, key);
  return key;
}

function where(cwd: string | undefined, home: string): string {
  if (!cwd) return "unknown folder";
  return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
}

/** The note for a session, or undefined when nobody else works in its repo. */
export function neighboursNote(hook: { session_id?: string; cwd?: string }, cfg: NeighbourConfig): string | undefined {
  const me = hook.session_id ?? "";
  const myRepo = repoOf(hook.cwd || process.cwd());
  // A session that changes folder leaves one transcript per folder: keep the newest.
  const newest = new Map<string, { path: string; mtime: number }>();
  for (const dir of safeReaddir(cfg.projectsDir)) {
    for (const f of safeReaddir(join(cfg.projectsDir, dir))) {
      if (!f.endsWith(".jsonl")) continue;
      const path = join(cfg.projectsDir, dir, f);
      const sid = basename(f, ".jsonl");
      const mtime = statSync(path).mtimeMs;
      if (sid === me || cfg.now - mtime > cfg.windowMin * 60_000) continue;
      if (!newest.has(sid) || mtime > newest.get(sid)!.mtime) newest.set(sid, { path, mtime });
    }
  }
  const rows: string[] = [];
  for (const [sid, { path, mtime }] of [...newest].sort((a, b) => b[1].mtime - a[1].mtime)) {
    const info = describe(path, sid, cfg);
    if (!info.entrypoint || !cfg.entrypoints.includes(info.entrypoint) || repoOf(info.cwd) !== myRepo) continue;
    const name = info.title ? `"${info.title}"` : `untitled, ${info.promptKind}: "${info.prompt ?? "?"}"`;
    const branch = info.branch && info.branch !== "HEAD" ? ` · ${info.branch}` : "";
    rows.push(`- ${name} · ${where(info.cwd, cfg.home)}${branch} · ${Math.floor((cfg.now - mtime) / 60_000)} min ago`);
  }
  if (rows.length === 0) return undefined;
  const hidden = rows.length - cfg.maxShown;
  return `Other interactive sessions active in the same repo in the last ${cfg.windowMin} minutes:\n`
    + rows.slice(0, cfg.maxShown).join("\n")
    + (hidden > 0 ? `\n- and ${hidden} more` : "")
    + "\nBefore touching their files or their branch, message them once to split the scope.";
}

export function configFromEnv(env: NodeJS.ProcessEnv, now = Date.now()): NeighbourConfig {
  const home = homedir();
  return {
    projectsDir: env.NEIGHBOURS_PROJECTS_DIR || join(home, ".claude", "projects"),
    windowMin: Number(env.NEIGHBOURS_WINDOW_MIN) || 20,
    maxShown: Number(env.NEIGHBOURS_MAX_SHOWN) || 6,
    entrypoints: (env.NEIGHBOURS_ENTRYPOINTS || "claude-desktop,cli").split(",").map((s) => s.trim()).filter(Boolean),
    home,
    now,
  };
}

if (import.meta.main) {
  // A context note is not worth a broken start: any error and the session starts silent.
  try {
    let hook: { session_id?: string; cwd?: string } = {};
    try { hook = JSON.parse(readFileSync(0, "utf8")); } catch { /* no payload */ }
    const note = neighboursNote(hook, configFromEnv(process.env));
    if (note) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: note } }));
  } catch { /* silent */ }
}
