/**
 * THE GATE of every timed road that removes folders: the server's GC, the end of a session, the
 * native chats, the nightly command. Each asks `unsaved` right before a folder goes; the gate reads
 * the mode again at every question, applies the one rule (`worktree-gc-saved.ts`) and leaves the
 * trace a removed folder can be rebuilt from.
 *
 *   ~/.topics/worktree-sweep/removals.jsonl         one line BEFORE a folder goes: path, repo, branch, commit
 *   ~/.topics/worktree-sweep/cleanup-last-<road>.json  the last round: removed, kept and why, free disk
 *   ~/.topics/worktree-sweep/cleanup-history.jsonl  every round, without the list of the kept
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { WorktreeGcMode } from "../../shared/worktree-settings";
import { readProcessCwds, type ProcessRead } from "../lib/process-cwds";
import { defaultRunGit, type GitRunner } from "./own-commits";
import { ARCHIVE_REF_PREFIX } from "./worktree-archive";
import { createRemoteTips, notFullySaved, type CleanupFolder, type SavedDb } from "./worktree-gc-saved";

export type CleanupRoad = "gc" | "session-end" | "native-chat" | "nightly";

export interface CleanupReport {
  version: 1;
  road: CleanupRoad;
  mode: WorktreeGcMode;
  startedAt: string;
  finishedAt: string;
  freeBytesBefore: number | null;
  freeBytesAfter: number | null;
  /** `restore`: the command that puts the folder back. `archiveRefs`: what only the folder reached. */
  removed: Array<{ path: string; repo: string; branch: string | null; head: string | null; at: string; archiveRefs: Array<{ ref: string; sha: string }>; restore: string }>;
  kept: { reasons: Record<string, number>; folders: Array<{ path: string; reason: string }> };
}

export interface CleanupGate {
  mode: () => WorktreeGcMode;
  listOnly: () => boolean;
  /** `saved`: kept folders are left whole too, not even slimmed. */
  savedOnly: () => boolean;
  /** Why this folder stays, or null when it may go. `preview` leaves no trace and may reuse a recent process list. */
  unsaved: (f: CleanupFolder, opts?: { preview?: boolean }) => Promise<string | null>;
  /** Marks the start of a round (free disk). */
  begin: () => void;
  /** Closes the round: what this gate let go and is gone, plus the road's own reasons for the rest. */
  report: (reasons?: Record<string, number>, folders?: Array<{ path: string; reason: string }>) => Promise<CleanupReport>;
}

export interface CleanupGateOptions {
  road: CleanupRoad;
  mode: () => WorktreeGcMode;
  db: SavedDb | null;
  git?: GitRunner;
  readProcesses?: () => Promise<ProcessRead>;
  now?: () => number;
  /** Where the trace goes; absent = nothing is written (tests, previews). */
  reportDir?: string;
}

/** Processes read for a preview are good for this long: it judges many folders and removes none. */
const PREVIEW_PROCESSES_MS = 60_000;
/** A folder cleared longer ago than this and gone since was not removed by the round that closes now. */
const CLEARED_TTL_MS = 60 * 60_000;

const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export function createCleanupGate(o: CleanupGateOptions): CleanupGate {
  const git = o.git ?? defaultRunGit;
  const now = o.now ?? Date.now;
  const readProcesses = o.readProcesses ?? readProcessCwds;
  const remoteTips = createRemoteTips(git, now);
  const free = (): number | null => {
    try { const s = statfsSync(o.reportDir && existsSync(o.reportDir) ? o.reportDir : homedir()); return s.bavail * s.bsize; } catch { return null; }
  };
  const cleared = new Map<string, CleanupFolder & { head: string | null; at: number }>();
  const refused = new Map<string, string>();
  let started: { at: number; free: number | null } | null = null;
  let recent: { at: number; read: Promise<ProcessRead> } | null = null;
  const recentProcesses = (): Promise<ProcessRead> => {
    if (!recent || now() - recent.at > PREVIEW_PROCESSES_MS) recent = { at: now(), read: readProcesses() };
    return recent.read;
  };
  const begin = () => { started = { at: now(), free: free() }; };

  /** The line that names the folder is on disk before the folder goes: a crash in between must not lose it. */
  async function trace(f: CleanupFolder): Promise<string | null> {
    const h = await git(f.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const head = h.code === 0 ? h.stdout.trim() : null;
    const known = cleared.get(f.path);
    if (known && known.head === head) return null;
    const entry = { ...f, head, at: now() };
    if (o.reportDir) {
      try {
        mkdirSync(o.reportDir, { recursive: true });
        appendFileSync(join(o.reportDir, "removals.jsonl"), `${JSON.stringify({ ...entry, at: new Date(entry.at).toISOString(), road: o.road, mode: o.mode() })}\n`);
      } catch (err) {
        return `rapporto non scrivibile: ${(err as Error)?.message ?? err}`;
      }
    }
    cleared.set(f.path, entry);
    return null;
  }

  async function archiveRefsOf(f: CleanupFolder & { head: string | null }): Promise<Array<{ ref: string; sha: string }>> {
    const r = await git(f.repo, ["for-each-ref", "--format=%(objectname) %(refname)", ARCHIVE_REF_PREFIX]);
    if (r.code !== 0) return [];
    const ids = [f.id, basename(f.path).replace(/[^A-Za-z0-9]+/g, "-")].filter((x): x is string => !!x);
    return r.stdout.split("\n").filter(Boolean)
      .map((l) => ({ sha: l.slice(0, l.indexOf(" ")), ref: l.slice(l.indexOf(" ") + 1) }))
      .filter((x) => x.sha === f.head || ids.some((id) => x.ref.startsWith(`${ARCHIVE_REF_PREFIX}salvage/${id}/`) || x.ref === `${ARCHIVE_REF_PREFIX}wt-${id}`));
  }

  function write(report: CleanupReport): void {
    if (!o.reportDir) return;
    try {
      mkdirSync(o.reportDir, { recursive: true });
      const last = join(o.reportDir, `cleanup-last-${o.road}.json`);
      const tmp = `${last}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`);
      renameSync(tmp, last);
      appendFileSync(join(o.reportDir, "cleanup-history.jsonl"), `${JSON.stringify({ ...report, kept: { reasons: report.kept.reasons } })}\n`);
    } catch (err) {
      console.warn("[cleanup] report not written", err);
    }
  }

  return {
    mode: o.mode,
    listOnly: () => o.mode() === "list",
    savedOnly: () => o.mode() === "saved",
    begin,
    unsaved: async (f, opts = {}) => {
      if (!started) begin();
      const mode = o.mode();
      let why: string | null = null;
      if (mode === "list") why = "solo elenco";
      else if (mode !== "remove") {
        why = await notFullySaved(f, { db: o.db, git, now, remoteTips, readProcesses: opts.preview ? recentProcesses : readProcesses });
      }
      if (!why && !opts.preview) why = await trace(f);
      if (why) { refused.set(f.path, why); cleared.delete(f.path); } else refused.delete(f.path);
      return why;
    },
    report: async (reasons = {}, folders = []) => {
      const at = started ?? { at: now(), free: free() };
      started = null;
      const removed: CleanupReport["removed"] = [];
      for (const [path, f] of [...cleared]) {
        if (existsSync(path)) { if (now() - f.at > CLEARED_TTL_MS) cleared.delete(path); continue; }
        cleared.delete(path);
        removed.push({
          path, repo: f.repo, branch: f.branch, head: f.head, at: new Date(f.at).toISOString(), archiveRefs: await archiveRefsOf(f),
          restore: `git -C ${quoted(f.repo)} worktree add ${quoted(path)} ${f.branch ? quoted(f.branch) : `--detach ${f.head}`}`,
        });
      }
      const why = new Map([...folders.map((x) => [x.path, x.reason] as const), ...refused]);
      refused.clear();
      const report: CleanupReport = {
        version: 1, road: o.road, mode: o.mode(), startedAt: new Date(at.at).toISOString(), finishedAt: new Date(now()).toISOString(),
        freeBytesBefore: at.free, freeBytesAfter: free(), removed,
        kept: { reasons, folders: [...why].map(([path, reason]) => ({ path, reason })) },
      };
      write(report);
      return report;
    },
  };
}
