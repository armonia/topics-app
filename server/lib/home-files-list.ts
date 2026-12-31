/**
 * One folder of the home, read once. Never what is inside its folders: on macOS a
 * walk of the home folder raises a request for Photos, Contacts and every other
 * app's data in a row, and nobody asked to open those.
 */
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";
import type { HomeEntry } from "../../shared/home-files";
import { isInSecretFolder, isSecretFile } from "./home-files-path";
import { isTopicsSecretPath } from "./topics-secret-path";

export function describeEntry(root: string, folder: string, name: string): HomeEntry | null {
  const path = join(folder, name);
  let stat;
  try { stat = lstatSync(path); } catch { return null; }
  const entry: HomeEntry = {
    name, size: stat.size, mtime: Math.round(stat.mtimeMs),
    kind: stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other",
  };
  if (stat.isSymbolicLink()) {
    entry.kind = "link";
    try {
      // Read as text first: following a link that leads outside could wake a disk that is not there.
      const inside = isInsideDir(resolve(dirname(path), readlinkSync(path)), root);
      const real = inside ? realpathSync(path) : null;
      if (real === null || !isInsideDir(real, root)) entry.outside = true;
      else {
        const target = statSync(real);
        entry.kind = target.isDirectory() ? "folder" : "file";
        entry.linked = true;
        entry.size = target.size;
        if (isSecretFile(root, real)) entry.secret = true;
      }
    } catch { /* broken: it stays a link */ }
  }
  // A folder is a place of keys by itself; a word in its name says nothing of the files in it.
  if (entry.kind === "folder" ? isInSecretFolder(root, path) : isSecretFile(root, path)) entry.secret = true;
  return entry;
}

/** Past this the date and the size of every entry cost more than the first drawing can wait. */
const ROUGH_FROM = 1_500;

/**
 * The names and the kinds of a large folder, which the disk gives together in one
 * read: what the first drawing needs. Null for a folder small enough to be read
 * whole at once. The size is -1 where it was not asked.
 */
export function roughFolder(root: string, real: string): HomeEntry[] | null {
  const items = readdirSync(real, { withFileTypes: true });
  if (items.length <= ROUGH_FROM) return null;
  const allSecret = isInSecretFolder(root, real);
  const entries: HomeEntry[] = [];
  for (const item of items) {
    if (item.isSymbolicLink()) {
      const link = describeEntry(root, real, item.name);
      if (link) entries.push(link);
      continue;
    }
    const entry: HomeEntry = { name: item.name, kind: item.isDirectory() ? "folder" : item.isFile() ? "file" : "other", size: -1, mtime: 0 };
    if (allSecret || (entry.kind === "folder" ? isInSecretFolder(root, join(real, item.name)) : isSecretFile(root, join(real, item.name)))) entry.secret = true;
    entries.push(entry);
  }
  return entries;
}

/** `real` is a real path the boundary already accepted, `root` the real home folder. */
export function listFolder(root: string, real: string): HomeEntry[] {
  const entries: HomeEntry[] = [];
  for (const name of readdirSync(real)) {
    const entry = describeEntry(root, real, name);
    if (entry) entries.push(entry);
  }
  return entries;
}

export interface FoundEntry extends HomeEntry { folder: string }

/** A result of a search that is in a folder Topics keeps for itself, or a link into one: it is left out. */
export function leadsToTopics(path: string, entry: HomeEntry): boolean {
  if (isTopicsSecretPath(path)) return true;
  if (!entry.linked) return false;
  try { return isTopicsSecretPath(realpathSync(path)); } catch { return true; }
}

const WALK_MS = 1_500;
export const FOUND_MAX = 200;

/**
 * Names that contain `q`, nearest folders first, for the systems without an
 * index to ask. NEVER on macOS: there the index answers, and a walk would raise
 * a permission request for every folder it touches.
 */
export function walkForName(root: string, folder: string, q: string, skip: ReadonlySet<string>): FoundEntry[] {
  const wanted = q.toLowerCase();
  const until = performance.now() + WALK_MS;
  const found: FoundEntry[] = [];
  const queue = [folder];
  for (let next = queue.shift(); next !== undefined && found.length < FOUND_MAX && performance.now() < until; next = queue.shift()) {
    let items;
    try { items = readdirSync(next, { withFileTypes: true }); } catch { continue; }
    for (const item of items) {
      if (item.name.toLowerCase().includes(wanted) && found.length < FOUND_MAX) {
        const entry = describeEntry(root, next, item.name);
        if (entry && !leadsToTopics(join(next, item.name), entry)) found.push({ ...entry, folder: next });
      }
      if (item.isDirectory() && !skip.has(item.name) && !isTopicsSecretPath(item.name)) queue.push(join(next, item.name));
    }
  }
  return found;
}
