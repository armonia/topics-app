/**
 * TOPICS' OWN TRASH, for the systems that have none (a headless Linux node, Windows): without it a folder either
 * was deleted at once or stayed for ever. And the one door (`folderTrash`) every automatic removal goes through.
 *
 *   {TOPICS_HOME}/removed-folders/{ms}-{rand}/entry.json   where it came from, repository, branch, commit, card, when
 *   {TOPICS_HOME}/removed-folders/{ms}-{rand}/folder       the folder, minus what can be rebuilt (`worktree-slim.ts`)
 *
 * In by `rename` only: never a copy, so a folder on another disk stays where it is. Out by
 * `bun run scripts/topics-trash.ts restore <id>`, or for good after 7 days; sooner, the oldest first and never before
 * 24 hours, while free disk is under the floor the dispatcher already stops at (`worktree_disk_floor_gb`).
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { hasTrash, moveToTrash, type FolderOrigin, type MoveToTrash, type TrashResult } from "../lib/trash";
import { readVolume } from "../lib/worktree-disk";
import { topicsHome } from "./daemon-state";
import { defaultRunGit, type GitRunner } from "./own-commits";
import { ARCHIVE_REF_PREFIX } from "./worktree-archive";
import { directorySizeBytes, slimWorktree } from "./worktree-slim";
import { taskOfWorktree } from "./worktree-task-of";

const KEEP_MS = 7 * 24 * 3_600_000;
const SHORT_DISK_KEEP_MS = 24 * 3_600_000;
const ENTRY_NAME = /^\d{13}-[0-9a-f]{6}$/;

interface EntryCard {
  version: 1;
  id: string;
  from: string;
  name: string;
  repo: string | null;
  branch: string | null;
  head: string | null;
  task: string | null;
  at: string;
  bytes: number;
}
export interface TopicsTrashEntry extends EntryCard {
  /** Where the folder is now. */
  folder: string;
}

export const topicsTrashDir = (env: NodeJS.ProcessEnv = process.env): string => join(topicsHome(env), "removed-folders");
/** The commit of an entry is held while the entry lives: its branch may be deleted right after. */
export const trashRef = (id: string): string => `${ARCHIVE_REF_PREFIX}trash/${id}`;

const realDirectory = (path: string): boolean => {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
};

/** The entries Topics wrote, the oldest first. Anything else in there (a link, a card that names another entry) is not listed. */
export function listTopicsTrash(dir: string = topicsTrashDir()): TopicsTrashEntry[] {
  if (!realDirectory(dir)) return [];
  const out: TopicsTrashEntry[] = [];
  for (const id of readdirSync(dir)) {
    const at = join(dir, id);
    const folder = join(at, "folder");
    if (!ENTRY_NAME.test(id) || !realDirectory(at) || !realDirectory(folder)) continue;
    try {
      if (!lstatSync(join(at, "entry.json")).isFile()) continue;
      const card = JSON.parse(readFileSync(join(at, "entry.json"), "utf8")) as EntryCard;
      if (card.version === 1 && card.id === id && Number.isFinite(Date.parse(card.at))) out.push({ ...card, folder });
    } catch { /* no card of ours */ }
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

interface MoveDeps {
  dir: string;
  git?: GitRunner;
  now?: () => number;
  deviceOf?: (path: string) => number;
  rename?: (from: string, to: string) => void;
}

export async function moveToTopicsTrash(path: string, origin: FolderOrigin, d: MoveDeps): Promise<TrashResult> {
  const git = d.git ?? defaultRunGit;
  const deviceOf = d.deviceOf ?? ((p: string) => statSync(p).dev);
  const now = (d.now ?? Date.now)();
  const id = `${String(now).padStart(13, "0")}-${randomBytes(3).toString("hex")}`;
  const at = join(d.dir, id);
  const repo = origin.repo ?? null;
  let head: string | null = null;
  let made = false;
  try {
    mkdirSync(d.dir, { recursive: true, mode: 0o700 });
    if (!realDirectory(d.dir)) return { ok: false, error: `${d.dir} non è una cartella vera` };
    if (deviceOf(path) !== deviceOf(d.dir)) return { ok: false, error: "il cestino di Topics è su un altro disco" };
    mkdirSync(at);
    made = true;
    if (repo) {
      const tip = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      head = tip.code === 0 ? tip.stdout.trim() : null;
      if (head && (await git(repo, ["update-ref", trashRef(id), head])).code !== 0) throw new Error("il commit della cartella non è stato fissato");
      // Asked to git while the folder is still a checkout: afterwards nobody could say what is ignored.
      await slimWorktree(path);
    }
    const bytes = await directorySizeBytes(path);
    const card: EntryCard = {
      version: 1, id, from: path, name: basename(path), repo, branch: origin.branch ?? null, head,
      task: origin.task ?? null, at: new Date(now).toISOString(), bytes,
    };
    // The card first: a folder in there that nobody can place would be worse than one that stays.
    writeFileSync(join(at, "entry.json"), `${JSON.stringify(card, null, 2)}\n`);
    (d.rename ?? renameSync)(path, join(at, "folder"));
    return { ok: true, via: "topics", target: join(at, "folder"), bytes };
  } catch (err) {
    if (made) {
      try { unlinkSync(join(at, "entry.json")); } catch { /* not written yet */ }
      try { rmdirSync(at); } catch { /* not empty: left for a person */ }
      if (repo && head) await git(repo, ["update-ref", "-d", trashRef(id)]).catch(() => undefined);
    }
    return { ok: false, error: `non spostata nel cestino di Topics: ${(err as Error)?.message ?? err}` };
  }
}

interface ExpireDeps {
  dir: string;
  now: number;
  /** Free GB under which the oldest go early (`resolveWorktreeDiskFloorGb`). */
  floorGb: number;
  /** Null when nobody can measure it: that is not a short disk. */
  freeGb?: () => number | null;
  git?: GitRunner;
}

/** Deletes for good the entries whose time is over. Returns how many went. A time in the future (a clock set back) waits. */
export async function expireTopicsTrash(d: ExpireDeps): Promise<number> {
  const git = d.git ?? defaultRunGit;
  const freeGb = d.freeGb ?? (() => readVolume(d.dir)?.freeGb ?? null);
  const shortDisk = (): boolean => { const free = freeGb(); return free !== null && free < d.floorGb; };
  let gone = 0;
  for (const e of listTopicsTrash(d.dir)) {
    const age = d.now - Date.parse(e.at);
    if (age < SHORT_DISK_KEEP_MS || (age < KEEP_MS && !shortDisk())) continue;
    try {
      // The folder before its card: a deletion cut short is still an entry, and the next round ends it.
      // `rm` unlinks a link it meets, it never goes through it.
      await rm(e.folder, { recursive: true, force: true });
      await rm(join(d.dir, e.id), { recursive: true, force: true });
      if (e.repo && e.head) await git(e.repo, ["update-ref", "-d", trashRef(e.id)]).catch(() => undefined);
      gone++;
      console.log(`[topics-trash] deleted ${e.from} (${e.id}), there since ${e.at}`);
    } catch (err) {
      console.warn(`[topics-trash] ${e.id} could not be deleted`, err);
    }
  }
  return gone;
}

/** The e2e server says no: its folders must not fill the Trash of whoever runs it. */
export const usesSystemTrash = (env: NodeJS.ProcessEnv = process.env): boolean => env.TOPICS_E2E !== "1" && hasTrash(process.platform, env);

/** The one door of every automatic removal: the system's Trash, or Topics' own where there is none. */
export function folderTrash(db: Database | null, env: NodeJS.ProcessEnv = process.env): MoveToTrash {
  return async (path, origin = {}) => {
    if (usesSystemTrash(env)) return moveToTrash(path);
    let task = origin.task ?? null;
    if (!task && db && origin.worktreeId) try { task = taskOfWorktree(db, origin.worktreeId).taskId; } catch { /* the card is a label, not a condition */ }
    return moveToTopicsTrash(path, { ...origin, task }, { dir: topicsTrashDir(env) });
  };
}
