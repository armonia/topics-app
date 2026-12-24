/**
 * Saving a text so that no failure leaves half of it: the document holds the old
 * text whole or the new one whole.
 *
 * TWO WAYS. On macOS the new text is written in a clone of the file, which has its
 * tags, permissions and dates, and the two change places in one step of the
 * kernel. Where that cannot be done (a file with two names, another system, a
 * folder that takes no new names) the file is written in place, as only that keeps
 * it the same file, after the old and the new text are both safe on the disk. If
 * the process dies in between, they are found at the next opening and the save is
 * finished.
 *
 * What is kept meanwhile is in one folder of Topics, by the file's own number and
 * not by its name: a file with two names is found from either.
 *
 * Saves and what finishes them run one after the other, in the thread of the
 * writes: a save still going on is never taken for one that died.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, unlinkSync, writeSync, type Stats,
} from "node:fs";
import { join } from "node:path";
import { HomeFileError, openChecked, versionOf } from "./home-files-path";
import { cloneFile, exchangeNames } from "./rename-exclusive";

type Write = (fd: number, bytes: Uint8Array, offset: number, length: number, position: number) => number;

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const STALE_MS = 24 * 60 * 60_000;

const keptFolder = (home: string): string => join(realpathSync(home), ".topics", "unfinished-saves");
const keptFor = (home: string, stat: Stats): string => join(keptFolder(home), `${stat.dev}-${stat.ino}`);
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
function saveInPlace(kept: string, real: string, fd: number, bytes: Uint8Array, write: Write): void {
  mkdirSync(kept, { mode: 0o700 });
  try {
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
    sweep(folder);
    const bytes = Buffer.from(text, "utf8");
    const saved = saveByExchange(folder, real, stat, bytes);
    if (saved) return versionOf(saved);
    saveInPlace(keptFor(home, stat), real, fd, bytes, write);
    return versionOf(fstatSync(fd));
  } finally { closeSync(fd); }
}

/** Before a file is read: a save of it that did not end must be finished first, in the thread of the writes. */
export function refuseUnfinished(home: string, real: string): void {
  if (present(keptFor(home, statSync(real)))) throw new HomeFileError("unfinished_save");
}

/** Every byte is of the one text or of the other, in its place, or was never written: what a save cut in half leaves. */
function isHalfSaved(now: Uint8Array, before: Uint8Array, after: Uint8Array): boolean {
  if (now.length > Math.max(before.length, after.length)) return false;
  return now.every((byte, i) => byte === after[i] || byte === before[i] || byte === 0);
}

/** Finishes a save cut in half: the new text, which the person asked for, or the old one when the new does not fit. */
export function finishSave(home: string, real: string): void {
  const kept = keptFor(home, statSync(real));
  if (!present(kept)) return;
  if (present(join(kept, "before"))) {
    const [before, after] = [readFileSync(join(kept, "before")), readFileSync(join(kept, "after"))];
    const fd = openSync(real, constants.O_RDWR | NO_FOLLOW);
    try {
      const now = readFileSync(fd);
      if (!now.equals(before) && !now.equals(after)) {
        if (!isHalfSaved(now, before, after)) {
          // Another program has written it since: the file is as they left it, and the two texts are not thrown away.
          renameSync(kept, `${kept}-${randomBytes(4).toString("hex")}`);
          return;
        }
        try { putWhole(fd, after); } catch {
          try { putWhole(fd, before); } catch { throw new HomeFileError("unfinished_save"); }
        }
      }
    } finally { closeSync(fd); }
  }
  rmSync(kept, { recursive: true, force: true });
}
