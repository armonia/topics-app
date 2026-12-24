/**
 * THE GATE of every timed road that removes folders: the server's GC, the end of a session, the
 * native chats, the nightly command. Each asks `unsaved` right before a folder goes; the gate reads
 * the mode again at every question, applies the one rule (`worktree-gc-saved.ts`) and leaves the
 * trace a removed folder can be rebuilt from.
 *
 *   ~/.topics/worktree-sweep/removals.jsonl         one line BEFORE a folder goes: path, repo, branch, commit
 *   ~/.topics/worktree-sweep/cleanup-last-<road>.json  the last round: removed, kept and why, free disk
 *   ~/.topics/worktree-sweep/cleanup-history.jsonl  every round, without the list of the kept
 *
 * The gate also does the removal (`remove`), so that the last look at the files sits right before it. The folder goes
 * to the system's Trash, whole: a mistake can be taken back. Topics never empties the Trash, so that space is counted
 * apart and never as freed. Where there is no Trash, `git worktree remove` without `--force`, and the report says so.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { WorktreeGcMode } from "../../shared/worktree-settings";
import type { ProcessRead } from "../lib/process-cwds";
import { defaultRunGit, type GitRunner } from "./own-commits";
import { ARCHIVE_REF_PREFIX } from "./worktree-archive";
import { ownIgnoredAt } from "../lib/own-ignored-file";
import { worktreeRegistrationLost } from "./worktree-registration";
import type { TrashResult } from "../lib/trash";
import { createLinksOf, createRemoteTips, fileOnlyInFolder, notFullySaved, readOpenPaths, type CleanupFolder, type SavedDb } from "./worktree-gc-saved";
import { worktreeHasUncommitted } from "./branch-custody";
import { readLockOffDisk } from "./worktree-owner";
import { directorySizeBytes } from "./worktree-slim";

export type CleanupRoad = "gc" | "session-end" | "native-chat" | "nightly";

export interface CleanupReport {
  version: 1;
  road: CleanupRoad;
  mode: WorktreeGcMode;
  startedAt: string;
  finishedAt: string;
  freeBytesBefore: number | null;
  freeBytesAfter: number | null;
  /** Why the round only listed although nobody chose `list`; null when it did not. */
  held: string | null;
  trash: "used" | "absent";
  /** Moved, not freed: the space comes back when a person empties the Trash. */
  inTrashBytes: number;
  /** Really deleted, on a system without a Trash. */
  deletedBytes: number;
  /** `restore`: the command that puts the folder back. `archiveRefs`: what only the folder reached. */
  removed: Array<{ path: string; repo: string; branch: string | null; head: string | null; at: string; bytes: number; to: "trash" | "deleted" | "unknown"; ignored: string[]; archiveRefs: Array<{ ref: string; sha: string }>; restore: string }>;
  kept: { reasons: Record<string, number>; folders: Array<{ path: string; reason: string }> };
}

export interface CleanupGate {
  mode: () => WorktreeGcMode;
  listOnly: () => boolean;
  /** `saved`: kept folders are left whole too, not even slimmed. */
  savedOnly: () => boolean;
  /** Why this folder stays, or null when it may go. `preview` leaves no trace and may reuse a recent process list. */
  unsaved: (f: CleanupFolder, opts?: { preview?: boolean }) => Promise<string | null>;
  /** Takes the folder away after one last look at its files. Null when it is gone, else why it stayed. */
  remove: (f: CleanupFolder) => Promise<string | null>;
  /** Folders go to the Trash here: their space is not freed. */
  usesTrash: boolean;
  /** Marks the start of a round (free disk). */
  begin: () => void;
  /** Closes the round: what this gate let go and is gone, plus the road's own reasons for the rest. */
  report: (reasons?: Record<string, number>, folders?: Array<{ path: string; reason: string }>) => Promise<CleanupReport>;
}

export interface CleanupGateOptions {
  road: CleanupRoad;
  mode: () => WorktreeGcMode;
  /** Why the mode is held at `list`, for the report. */
  held?: () => string | null;
  db: SavedDb | null;
  /** The system's Trash; absent = this system has none, and a folder is deleted by git. */
  trash?: (path: string) => Promise<TrashResult>;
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

const REMOVE_TIMEOUT_MS = 5 * 60_000;

const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export function createCleanupGate(o: CleanupGateOptions): CleanupGate {
  const git = o.git ?? defaultRunGit;
  const now = o.now ?? Date.now;
  const readProcesses = o.readProcesses ?? readOpenPaths;
  const linksOf = createLinksOf(now);
  const remoteTips = createRemoteTips(git, now);
  const free = (): number | null => {
    try { const s = statfsSync(o.reportDir && existsSync(o.reportDir) ? o.reportDir : homedir()); return s.bavail * s.bsize; } catch { return null; }
  };
  const cleared = new Map<string, CleanupFolder & { head: string | null; at: number }>();
  const taken = new Map<string, { bytes: number; to: "trash" | "deleted"; ignored: string[] }>();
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

  /** The files, asked after everything else. In `remove` the older rule holds: tool leftovers and regenerable names may go. */
  async function lastLook(f: CleanupFolder): Promise<{ why: string | null; ignored: string[] }> {
    const mode = o.mode();
    if (mode === "list") return { why: "solo elenco", ignored: [] };
    const lock = readLockOffDisk(f.path);
    if (!lock || lock.locked) return { why: "lucchetto sulla cartella", ignored: [] };
    if (mode === "saved") return { why: await fileOnlyInFolder(f.path, git), ignored: [] };
    const own = await ownIgnoredAt(f.path, f.repo);
    if (own) return { why: own, ignored: [] };
    // It also answers for a folder whose registration git has lost, which `status` alone never would.
    if ((await worktreeHasUncommitted(f.path, git, { repoPath: f.repo, branch: f.branch })) !== false) return { why: "file non salvati", ignored: [] };
    const status = await git(f.path, ["--no-optional-locks", "status", "--porcelain=v1", "--ignored"]);
    return { why: null, ignored: status.stdout.split("\n").filter((l) => l.startsWith("!! ")).map((l) => l.slice(3)).slice(0, 50) };
  }

  async function remove(f: CleanupFolder): Promise<string | null> {
    const bytes = await directorySizeBytes(f.path).catch(() => 0);
    const { why, ignored } = await lastLook(f).catch((err: Error) => ({ why: `lettura fallita: ${err.message}`, ignored: [] as string[] }));
    if (why) { refused.set(f.path, why); cleared.delete(f.path); return why; }
    let failed: string | null = null;
    if (o.trash) {
      const r = await o.trash(f.path).catch((err: Error): TrashResult => ({ ok: false, error: err.message }));
      // Never a deletion instead: a folder the Trash refuses stays where it is.
      if (!r.ok || existsSync(f.path)) failed = `Cestino: ${r.error ?? "la cartella è ancora lì"}`;
      // Only this registration: `prune` would also drop those of other folders that are merely missing.
      else await git(f.repo, ["worktree", "remove", f.path]);
    } else {
      const r = await git(f.repo, ["worktree", "remove", f.path], { timeoutMs: REMOVE_TIMEOUT_MS });
      // Nothing registered to remove, and the last look has just cleared it: only the folder is left to go.
      if (r.code !== 0 && o.mode() === "remove" && worktreeRegistrationLost(f.path)) await rm(f.path, { recursive: true, force: true }).catch(() => undefined);
      if (r.code !== 0 && existsSync(f.path)) failed = `git ha rifiutato: ${(r.stderr ?? "").trim().split("\n")[0] || r.code}`;
    }
    if (failed) { refused.set(f.path, failed); cleared.delete(f.path); return failed; }
    taken.set(f.path, { bytes, to: o.trash ? "trash" : "deleted", ignored });
    return null;
  }

  return {
    remove,
    usesTrash: !!o.trash,
    mode: o.mode,
    listOnly: () => o.mode() === "list",
    savedOnly: () => o.mode() === "saved",
    begin,
    unsaved: async (f, opts = {}) => {
      if (!started) begin();
      const mode = o.mode();
      let why: string | null = null;
      // A preview is only asked for the `saved` rule, also while a round may not remove yet.
      if (mode === "list" && !opts.preview) why = "solo elenco";
      else if (mode !== "remove" || opts.preview) {
        why = await notFullySaved(f, { db: o.db, git, now, remoteTips, linksOf, readProcesses: opts.preview ? recentProcesses : readProcesses });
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
        const how = taken.get(path) ?? { bytes: 0, to: "unknown" as const, ignored: [] };
        taken.delete(path);
        removed.push({
          ...how,
          path, repo: f.repo, branch: f.branch, head: f.head, at: new Date(f.at).toISOString(), archiveRefs: await archiveRefsOf(f),
          restore: `git -C ${quoted(f.repo)} worktree add ${quoted(path)} ${f.branch ? quoted(f.branch) : `--detach ${f.head}`}`,
        });
      }
      const bytesTo = (to: string) => removed.reduce((n, r) => n + (r.to === to ? r.bytes : 0), 0);
      const why = new Map([...folders.map((x) => [x.path, x.reason] as const), ...refused]);
      refused.clear();
      const report: CleanupReport = {
        version: 1, road: o.road, mode: o.mode(), startedAt: new Date(at.at).toISOString(), finishedAt: new Date(now()).toISOString(),
        freeBytesBefore: at.free, freeBytesAfter: free(), held: o.held?.() ?? null, trash: o.trash ? "used" : "absent",
        inTrashBytes: bytesTo("trash"), deletedBytes: bytesTo("deleted"), removed,
        kept: { reasons, folders: [...why].map(([path, reason]) => ({ path, reason })) },
      };
      write(report);
      return report;
    },
  };
}
