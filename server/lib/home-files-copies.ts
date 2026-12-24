/**
 * The folder a copy is made in, and how it goes away when the process making it
 * died (HOME-FILE-04).
 *
 * Its name and its number are written down in Topics' own folder. At the next
 * start only what is written there is removed, and only if it is still that very
 * folder: a name that looks like ours proves nothing.
 *
 * The copy grows one level below, in a folder no door opens: until it has its
 * place it may be an `.env` under another name.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { TOPICS_SECRET_FOLDER } from "./topics-secret-path";

interface CopyNote { path: string; pid: number; id?: string }

const notesFolder = (home: string): string => join(realpathSync(home), ".topics", "unfinished-copies");
const idOf = (path: string): string => { const stat = lstatSync(path); return `${stat.dev}-${stat.ino}`; };

/** A folder of this call alone, in `parent`, written down before it exists. `remove` takes it away with all it holds. */
export function makeCopyFolder(home: string, parent: string): { aside: string; remove(): void } {
  const name = `.topics-copy-${randomBytes(8).toString("hex")}`;
  const own = join(parent, name);
  const aside = join(own, TOPICS_SECRET_FOLDER);
  const notes = notesFolder(home);
  mkdirSync(notes, { recursive: true, mode: 0o700 });
  const note = join(notes, `${name.slice(1)}.json`);
  const write = (id?: string) => writeFileSync(note, JSON.stringify({ path: own, pid: process.pid, id } satisfies CopyNote), { mode: 0o600 });
  const forget = (): void => rmSync(note, { force: true });
  const remove = (): void => { rmSync(own, { recursive: true, force: true }); forget(); };
  write();
  try {
    // Refused if it exists: from here on the folder is this call's own.
    mkdirSync(own, { mode: 0o700 });
  } catch (error) { forget(); throw error; }
  write(idOf(own));
  try { mkdirSync(aside, { mode: 0o700 }); } catch (error) { remove(); throw error; }
  return { aside, remove };
}

function isAlive(pid: number): boolean {
  // In this process copies and this sweep run one after the other: none is going on.
  if (pid === process.pid || !(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Removes the folders of copies whose process died. */
export function sweepCopies(home: string): void {
  const notes = notesFolder(home);
  let names: string[];
  try { names = readdirSync(notes); } catch { return; }
  for (const name of names) {
    const file = join(notes, name);
    try {
      const { path, pid, id } = JSON.parse(readFileSync(file, "utf8")) as CopyNote;
      if (`${basename(path).slice(1)}.json` !== name || !/^\.topics-copy-[0-9a-f]{16}$/.test(basename(path))) continue;
      if (isAlive(pid)) continue;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      // Died before its number was written: only an empty folder can be ours.
      if (stat?.isDirectory() && !id) { try { rmdirSync(path); } catch { /* somebody put something in it */ } }
      else if (stat?.isDirectory() && idOf(path) === id) rmSync(path, { recursive: true, force: true });
      rmSync(file, { force: true });
    } catch { /* unreadable, or macOS said no: at the next start */ }
  }
}
