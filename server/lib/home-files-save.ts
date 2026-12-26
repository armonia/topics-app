/**
 * Saving a text so that no failure leaves half of it: the document holds the old
 * text whole or the new one whole.
 *
 * TWO WAYS. On macOS the new text is written in a clone of the file, which has its
 * tags, permissions and dates, and the two change places in one step of the
 * kernel. Where that cannot be done (a file with two names, another system, a
 * folder that takes no new names) the file is written in place, as only that keeps
 * it the same file, after the old and the new text are both safe on the disk.
 *
 * IF THE PROCESS DIES IN BETWEEN, the next opening finds them. The save is finished
 * only when the file is certainly that save cut in half; in any doubt the file
 * stays as it is, and the person is told that the texts are there to be seen.
 *
 * What is kept may be the text of an `.env`, under a neutral name: it lies in a
 * folder no door opens (`topics-secret-path.ts`), which only this account enters.
 * It is in one folder of Topics, by the file's own number (a file with
 * two names, or a new one, is found) and with its path (a file another program
 * replaced with a new one is found too). Some disks give the number of a file that
 * is gone to the next one made: a file born after the save is not the one saved.
 *
 * Saves and what finishes them run one after the other, in the thread of the
 * writes: a save still going on is never taken for one that died.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync, type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import { HomeFileError, openChecked, versionOf } from "./home-files-path";
import { cloneFile, exchangeNames } from "./rename-exclusive";
import { TOPICS_SECRET_FOLDER } from "./topics-secret-path";
import type { HomeAside } from "../../shared/home-files";

type Write = (fd: number, bytes: Uint8Array, offset: number, length: number, position: number) => number;

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const STALE_MS = 24 * 60 * 60_000;
/** A save writes for a moment: a file changed later than this after it began was changed by somebody else. */
const SAVE_MS = 10_000;

const keptFolder = (home: string): string => join(realpathSync(home), ".topics", "unfinished-saves", TOPICS_SECRET_FOLDER);
const numberOf = (stat: Stats): string => `${stat.dev}-${stat.ino}`;
const present = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });

/** The whole text, on the disk and not only on its way there. */
function putWhole(fd: number, bytes: Uint8Array, write: Write = writeSync): void {
  let at = 0;
  while (at < bytes.length) at += write(fd, bytes, at, bytes.length - at, at);
  ftruncateSync(fd, bytes.length);
  fsyncSync(fd);
}

/**
 * Puts `aside` in the place of `real`, if what was there is still `version`. The
 * look comes after the exchange, when nobody can slip in between: a file somebody
 * saved meanwhile goes back in its place. False when the disk cannot exchange.
 */
export function exchangeIfStill(aside: string, real: string, version: string): boolean {
  if (!exchangeNames(aside, real)) return false;
  if (versionOf(lstatSync(aside)) === version) return true;
  exchangeNames(aside, real);
  throw new HomeFileError("changed_on_disk");
}

/** By the exchange. Null when this file or this disk cannot: nothing has been touched. */
function saveByExchange(folder: string, real: string, stat: Stats, bytes: Uint8Array): Stats | null {
  const aside = join(folder, `new-${randomBytes(8).toString("hex")}`);
  if (stat.nlink !== 1 || !cloneFile(real, aside)) return null;
  const ours = lstatSync(aside).ino;
  try {
    const fd = openSync(aside, constants.O_RDWR | NO_FOLLOW);
    let saved: Stats;
    try {
      const made = fstatSync(fd);
      // A clone belongs to whoever makes it: a file of somebody else would change hands.
      if (made.uid !== stat.uid || made.gid !== stat.gid || made.mode !== stat.mode) return null;
      putWhole(fd, bytes);
      saved = fstatSync(fd);
    } finally { closeSync(fd); }
    return exchangeIfStill(aside, real, versionOf(stat)) ? saved : null;
  } finally {
    // Only our own copy or the very text that was replaced; anything else is somebody's, and stays.
    const left = present(aside);
    if (left && (left.ino === ours || versionOf(left) === versionOf(stat))) unlinkSync(aside);
  }
}

/** In place, with both texts kept until the new one is whole. */
function saveInPlace(kept: string, real: string, born: number, fd: number, bytes: Uint8Array, write: Write): void {
  mkdirSync(kept, { mode: 0o700 });
  try {
    writeFileSync(join(kept, "about.json"), JSON.stringify({ path: real, at: Date.now(), born } satisfies About), { mode: 0o600 });
    const after = openSync(join(kept, "after"), "wx", 0o600);
    try { putWhole(after, bytes); } finally { closeSync(after); }
    const part = openSync(join(kept, "before.part"), "wx", 0o600);
    try { putWhole(part, readFileSync(real)); } finally { closeSync(part); }
    // This name says that both are whole: without it nothing has been touched yet.
    renameSync(join(kept, "before.part"), join(kept, "before"));
  } catch (error) {
    rmSync(kept, { recursive: true, force: true });
    throw error;
  }
  try { putWhole(fd, bytes, write); } catch (error) {
    // Refused half way: the old text goes back. If that fails too, both stay kept for the next opening.
    try { putWhole(fd, readFileSync(join(kept, "before")), write); } catch { throw new HomeFileError("unfinished_save"); }
    rmSync(kept, { recursive: true, force: true });
    throw error;
  }
  rmSync(kept, { recursive: true, force: true });
}

/** Copies left by a process that died before its exchange, or right after it: the document was whole either way. */
function sweep(folder: string): void {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const stat = name.startsWith("new-") ? present(path) : undefined;
    if (stat && Date.now() - Math.max(stat.ctimeMs, stat.mtimeMs) > STALE_MS) unlinkSync(path);
  }
}

/** Saves over the version that was read. `write` is the write in place, for a test that makes it fail. */
export function writeHomeText(home: string, input: string, real: string, text: string, version: string, write: Write = writeSync): string {
  finishSave(home, real);
  const { fd, stat } = openChecked(home, input, real, constants.O_RDWR);
  try {
    if (versionOf(stat) !== version) throw new HomeFileError("changed_on_disk");
    const folder = keptFolder(home);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // One that was there already keeps the permissions it had.
    for (const own of [dirname(folder), folder]) chmodSync(own, 0o700);
    sweep(folder);
    const bytes = Buffer.from(text, "utf8");
    const saved = saveByExchange(folder, real, stat, bytes);
    if (!saved) saveInPlace(join(folder, numberOf(stat)), real, stat.birthtimeMs, fd, bytes, write);
    const saveVersion = versionOf(saved ?? fstatSync(fd));
    // The text just saved may be the very one that was put aside.
    finishSave(home, real);
    return saveVersion;
  } finally { closeSync(fd); }
}

/** Written beside the texts. `born` is when the file was made: moving it or writing in it does not change that. */
interface About { path: string; at: number; born: number }

interface Kept {
  dir: string;
  /** Set when the person has to look at it: the save will not be finished by itself. */
  aside: string | null;
  /** Kept for the very file that is there now, not for one that had its name. */
  same: boolean;
  at: number;
}

const KEPT_NAME = /^(\d+-\d+)(?:-aside-([0-9a-f]{8}))?$/;

/** What is kept for this file, the latest first. */
function keptOf(home: string, real: string): Kept[] {
  const folder = keptFolder(home);
  let names: string[];
  try { names = readdirSync(folder); } catch { return []; }
  if (names.length === 0) return [];
  const now = statSync(real);
  const out: Kept[] = [];
  for (const name of names) {
    const [, owner, aside = null] = KEPT_NAME.exec(name) ?? [];
    if (!owner) continue;
    const dir = join(folder, name);
    let about: Partial<About> | null = null;
    try { about = JSON.parse(readFileSync(join(dir, "about.json"), "utf8")) as Partial<About> | null; } catch { /* it died before anything was touched */ }
    // Not «equal»: giving a file an older date can move its birth back, never forward.
    const same = owner === numberOf(now) && !(typeof about?.born === "number" && now.birthtimeMs > about.born);
    if (same || about?.path === real) out.push({ dir, aside, same, at: typeof about?.at === "number" ? about.at : 0 });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Before a file is read: a save of it that did not end must be looked at first, in the thread of the writes. */
export function refuseUnfinished(home: string, real: string): void {
  if (keptOf(home, real).some((kept) => !kept.aside)) throw new HomeFileError("unfinished_save");
}

/**
 * Is this what our own write leaves when it stops? It goes in order over the old
 * text and cuts the file last, and so does the old text when it is put back. So
 * the file is a piece of the old, a piece of the new, the rest of the old, and it
 * is never shorter than the old. The old text whole is not half a save: nothing
 * was written, or it was put back and the person was told.
 */
function isHalfSaved(now: Uint8Array, before: Uint8Array, after: Uint8Array): boolean {
  if (now.length < before.length) return false;
  let from = 0;
  while (from < before.length && now[from] === before[from]) from++;
  let to = now.length;
  if (now.length === before.length) while (to > from && now[to - 1] === before[to - 1]) to--;
  return to > from && to <= after.length && Buffer.from(now.subarray(from, to)).equals(after.subarray(from, to));
}

/** Finishes the save when it is certainly ours. False: the file has not been touched. */
function finishOurs(real: string, dir: string, before: Uint8Array, after: Uint8Array): boolean {
  const seen = lstatSync(real);
  // The name `before` was given right before the first byte was written.
  const since = seen.mtimeMs - statSync(join(dir, "before")).ctimeMs;
  if (since < 0 || since > SAVE_MS || !isHalfSaved(readFileSync(real), before, after)) return false;
  let fd: number;
  try { fd = openSync(real, constants.O_RDWR | NO_FOLLOW); } catch { return false; }
  try {
    if (versionOf(fstatSync(fd)) !== versionOf(seen)) return false;
    try { putWhole(fd, after); return true; } catch {
      // No room for the new text: the old one goes back, and the new one stays to be seen.
      try { putWhole(fd, before); return false; } catch { throw new HomeFileError("unfinished_save"); }
    }
  } finally { closeSync(fd); }
}

/** Settles what a dead process left of a save: finished, or put aside for the person to see. */
export function finishSave(home: string, real: string): void {
  for (const { dir, aside, same } of keptOf(home, real)) {
    // Without this name the document was not touched, and the new text may not be whole.
    const started = present(join(dir, "before"));
    const [before, after] = started ? [readFileSync(join(dir, "before")), readFileSync(join(dir, "after"))] : [];
    if (!before || !after || readFileSync(real).equals(after) || (!aside && same && finishOurs(real, dir, before, after))) {
      rmSync(dir, { recursive: true, force: true });
    } else if (!aside) renameSync(dir, `${dir}-aside-${randomBytes(4).toString("hex")}`);
  }
}

/** The save the person has to be told about, if there is one. */
export function asideOf(home: string, real: string): HomeAside | undefined {
  const kept = keptOf(home, real).find((k) => k.aside);
  return kept && { id: kept.aside!, at: kept.at };
}

function asideById(home: string, real: string, id: string): string {
  const kept = keptOf(home, real).find((k) => k.aside && k.aside === id);
  if (!kept) throw new HomeFileError("not_found");
  return kept.dir;
}

/** The two texts of a save that was put aside. */
export function readAside(home: string, real: string, id: string): { before: Buffer; after: Buffer } {
  const dir = asideById(home, real, id);
  return { before: readFileSync(join(dir, "before")), after: readFileSync(join(dir, "after")) };
}

/** The person has seen them and does not need them. */
export function dropAside(home: string, real: string, id: string): void {
  rmSync(asideById(home, real, id), { recursive: true, force: true });
}
