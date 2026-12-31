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
 * to the Trash (`folderTrash`: the system's, or Topics' own where there is none): a mistake can be taken back, and that
 * space is counted apart, never as freed. With no Trash at all the folder stays.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { WorktreeGcMode } from "../../shared/worktree-settings";
import type { ProcessRead } from "../lib/process-cwds";
import { defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";
import { ARCHIVE_REF_PREFIX } from "../../scripts/lib/git/worktree-archive";
import { ownIgnoredAt } from "../../scripts/lib/git/own-ignored-file";
import type { MoveToTrash, TrashResult } from "../../scripts/lib/git/trash";
import { createLinksOf, createRemoteTips, fileOnlyInFolder, nestedCheckout, nestedCheckoutUnder, notFullySaved, readOpenPaths, type CleanupFolder, type SavedDb } from "./worktree-gc-saved";
import { worktreeHasUncommitted } from "./branch-custody";
import { readLockOffDisk } from "./worktree-owner";
import { directorySizeBytes } from "../../scripts/lib/git/worktree-slim";

export type CleanupRoad = "gc" | "session-end" | "native-chat" | "nightly" | "card-close";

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
  /** Moved, not freed: the space comes back when a person empties the system's Trash, or when Topics' own lets it go. */
  inTrashBytes: number;
  /** `restore`: the command that puts the folder back. `archiveRefs`: what only the folder reached. */
  removed: Array<{ path: string; repo: string; branch: string | null; head: string | null; at: string; bytes: number; to: "trash" | "unknown"; ignored: string[]; archiveRefs: Array<{ ref: string; sha: string }>; restore: string }>;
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
  /** A folder that is no checkout: mode, Trash, registered copies and the register line, then `take` removes it. */
  removePlain: (path: string, take: () => Promise<string | null>) => Promise<string | null>;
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
  /** The system's Trash; absent = this system has none, and every folder stays. */
  trash?: MoveToTrash;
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

const NO_TRASH = "nessun Cestino su questo sistema: la cartella resta";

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
  /** `repo` is empty for a folder that is no checkout: it has no commit and no git command puts it back. */
  const cleared = new Map<string, CleanupFolder & { head: string | null; at: number }>();
  const taken = new Map<string, { bytes: number; to: "trash"; ignored: string[] }>();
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
    const h = f.repo ? await git(f.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) : null;
    const head = h?.code === 0 ? h.stdout.trim() : null;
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
    if (!f.repo) return [];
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
    const nested = await nestedCheckout(f, git);
    if (nested) return { why: nested, ignored: [] };
    if (mode === "saved") return { why: await fileOnlyInFolder(f.path, f.repo, git), ignored: [] };
    const own = await ownIgnoredAt(f.path, f.repo);
    if (own) return { why: own, ignored: [] };
    // It also answers for a folder whose registration git has lost, which `status` alone never would.
    if ((await worktreeHasUncommitted(f.path, git, { repoPath: f.repo, branch: f.branch })) !== false) return { why: "file non salvati", ignored: [] };
    const status = await git(f.path, ["--no-optional-locks", "status", "--porcelain=v1", "--ignored"]);
    return { why: null, ignored: status.stdout.split("\n").filter((l) => l.startsWith("!! ")).map((l) => l.slice(3)).slice(0, 50) };
  }

  async function remove(f: CleanupFolder): Promise<string | null> {
    if (!o.trash) { refused.set(f.path, NO_TRASH); cleared.delete(f.path); return NO_TRASH; }
    const bytes = await directorySizeBytes(f.path).catch(() => 0);
    const { why, ignored } = await lastLook(f).catch((err: Error) => ({ why: `lettura fallita: ${err.message}`, ignored: [] as string[] }));
    if (why) { refused.set(f.path, why); cleared.delete(f.path); return why; }
    const r = await o.trash(f.path, { repo: f.repo, branch: f.branch, worktreeId: f.id }).catch((err: Error): TrashResult => ({ ok: false, error: err.message }));
    // Never a deletion instead: a folder the Trash refuses stays where it is.
    const failed = !r.ok || existsSync(f.path) ? `Cestino: ${r.error ?? "la cartella è ancora lì"}` : null;
    // Only this registration: `prune` would also drop those of other folders that are merely missing.
    if (!failed) await git(f.repo, ["worktree", "remove", f.path]);
    if (failed) { refused.set(f.path, failed); cleared.delete(f.path); return failed; }
    taken.set(f.path, { bytes: r.bytes ?? bytes, to: "trash", ignored });
    return null;
  }

  async function removePlain(path: string, take: () => Promise<string | null>): Promise<string | null> {
    if (!started) begin();
    let why = o.mode() === "list" ? "solo elenco" : !o.trash ? NO_TRASH : null;
    let bytes = 0;
    if (!why) {
      why = await nestedCheckoutUnder(path).catch((err: Error) => `lettura fallita: ${err.message}`);
      if (!why) bytes = await directorySizeBytes(path).catch(() => 0);
      why ??= await trace({ path, repo: "", branch: null }) ?? await take();
    }
    if (why) { refused.set(path, why); cleared.delete(path); return why; }
    refused.delete(path);
    taken.set(path, { bytes, to: "trash", ignored: [] });
    return null;
  }

  return {
    remove,
    removePlain,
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
      // Said here too: nothing is written or stopped for a folder that cannot go.
      else if (!o.trash) why = NO_TRASH;
      else {
        why = await nestedCheckout(f, git);
        if (!why && (mode !== "remove" || opts.preview)) {
          why = await notFullySaved(f, { db: o.db, git, now, remoteTips, linksOf, readProcesses: opts.preview ? recentProcesses : readProcesses });
        }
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
          restore: f.repo ? `git -C ${quoted(f.repo)} worktree add ${quoted(path)} ${f.branch ? quoted(f.branch) : `--detach ${f.head}`}` : "dal Cestino",
        });
      }
      const why = new Map([...folders.map((x) => [x.path, x.reason] as const), ...refused]);
      refused.clear();
      const report: CleanupReport = {
        version: 1, road: o.road, mode: o.mode(), startedAt: new Date(at.at).toISOString(), finishedAt: new Date(now()).toISOString(),
        freeBytesBefore: at.free, freeBytesAfter: free(), held: o.held?.() ?? null, trash: o.trash ? "used" : "absent",
        inTrashBytes: removed.reduce((n, r) => n + r.bytes, 0), removed,
        kept: { reasons, folders: [...why].map(([path, reason]) => ({ path, reason })) },
      };
      write(report);
      return report;
    },
  };
}
