/**
 * Every touch of the disk the home files make, one function each, all of them
 * synchronous: they run in a thread of their own (`home-files-thread.ts`) and
 * never on the server's loop. Each works out the boundary again from the path as
 * it was written.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isPlainFolder } from "./file-manager";
import { HEAVY_DIRS } from "./file-tree";
import {
  asHomeFileError, asText, copyWhole, createEntry, entryInHome, HomeFileError, moveIfFree, readHomeBytes, readHomeHead, realInHome,
  requireNoSecret, requireNoSecretInside, requireNotTopics, requireNotTopicsPlace, type HomeFileCode,
} from "./home-files-path";
import { asideOf, dropAside, finishSave, readAside, refuseUnfinished, writeHomeText } from "./home-files-save";
import { sweepCopies } from "./home-files-copies";
import { SECRET_SCAN_MAX } from "./secret-content";
import { describeEntry, FOUND_MAX, leadsToTopics, listFolder, roughFolder, walkForName, type FoundEntry } from "./home-files-list";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";

const TEXT_MAX = 2 * 1024 * 1024;
/** What the page can hold at once: past this the file manager shows it better. */
const RAW_MAX = 50 * 1024 * 1024;

type PlaceId = "home" | "desktop" | "documents" | "downloads" | "pictures" | "music" | "videos";
interface Place { id: PlaceId; path: string }

const LINUX_FOLDERS: Record<string, PlaceId> = {
  XDG_DESKTOP_DIR: "desktop", XDG_DOCUMENTS_DIR: "documents", XDG_DOWNLOAD_DIR: "downloads",
  XDG_PICTURES_DIR: "pictures", XDG_MUSIC_DIR: "music", XDG_VIDEOS_DIR: "videos",
};

/** Linux keeps these folders under the names of the person's language, in one file. */
function linuxPlaces(root: string): Place[] {
  let text: string;
  try { text = readFileSync(join(root, ".config", "user-dirs.dirs"), "utf8"); } catch { return []; }
  return [...text.matchAll(/^(XDG_[A-Z]+_DIR)="\$HOME\/([^"\n]+)"/gm)]
    .flatMap(([, key, folder]) => (LINUX_FOLDERS[key!] ? [{ id: LINUX_FOLDERS[key!]!, path: join(root, folder!) }] : []));
}

function places(home: string, platform: NodeJS.Platform): { home: string; places: Place[] } {
  const root = realpathSync(home);
  const named: Place[] = [
    { id: "desktop", path: join(root, "Desktop") }, { id: "documents", path: join(root, "Documents") },
    { id: "downloads", path: join(root, "Downloads") }, { id: "pictures", path: join(root, "Pictures") },
    { id: "music", path: join(root, "Music") }, { id: "videos", path: join(root, platform === "darwin" ? "Movies" : "Videos") },
  ];
  const own = platform === "linux" ? linuxPlaces(root) : [];
  // `existsSync` asks for the folder's own record, which macOS gives without a request.
  return { home: root, places: [{ id: "home", path: root }, ...(own.length > 0 ? own : named).filter((p) => existsSync(p.path))] };
}

const OPS = {
  places,
  /**
   * Already as JSON: the server passes it on without taking 10,000 entries apart again.
   * `quick`: a large folder may answer with `rough` entries, names and kinds alone.
   */
  list: (home: string, path: string, quick = false) => {
    const real = realInHome(home, path);
    requireNotTopicsPlace(path, real);
    if (!statSync(real).isDirectory()) throw new HomeFileError("not_a_folder");
    const root = realpathSync(home);
    const rough = quick ? roughFolder(root, real) : null;
    return JSON.stringify(rough ? { path: real, rough: true, entries: rough } : { path: real, entries: listFolder(root, real) });
  },
  text: (home: string, path: string, confirmed: boolean) => {
    const real = realInHome(home, path);
    requireNoSecret(home, path, real, confirmed);
    refuseUnfinished(home, real);
    const { bytes, version } = readHomeBytes(home, path, real, TEXT_MAX);
    if (!confirmed) requireNoSecretInside(real, bytes);
    return { path: real, content: asText(bytes), version, aside: asideOf(home, real) };
  },
  bytes: (home: string, path: string) => {
    const real = realInHome(home, path);
    requireNoSecret(home, path, real, false);
    refuseUnfinished(home, real);
    const { bytes } = readHomeBytes(home, path, real, RAW_MAX);
    requireNoSecretInside(real, bytes);
    return bytes;
  },
  /** The real file behind a name, when a picture of it may be made. */
  drawable: (home: string, path: string) => {
    const real = realInHome(home, path);
    requireNoSecret(home, path, real, false);
    refuseUnfinished(home, real);
    requireNoSecretInside(real, readHomeHead(home, path, real, SECRET_SCAN_MAX));
    return real;
  },
  /** The folder a search starts from. */
  searchable: (home: string, path: string) => {
    const real = realInHome(home, path);
    requireNotTopicsPlace(path, real);
    return real;
  },
  /** What the file manager is asked to show. Whether a folder is only a folder takes a look inside it, so it is asked here. */
  showable: (home: string, path: string) => {
    const real = realInHome(home, path);
    requireNotTopicsPlace(path, real);
    return { real, plain: isPlainFolder(real) };
  },
  write: (home: string, path: string, content: string, version: string) => {
    const real = realInHome(home, path);
    requireNotTopics(home, path, real);
    return { version: writeHomeText(home, path, real, content, version), aside: asideOf(home, real) };
  },
  /** The texts of a save of this file that was cut in half and put aside. What they hold may be a secret the file no longer has. */
  aside: (home: string, path: string, id: string, confirmed: boolean) => {
    const real = realInHome(home, path);
    requireNoSecret(home, path, real, confirmed);
    const { before, after } = readAside(home, real, id);
    if (!confirmed) for (const text of [before, after]) requireNoSecretInside(real, text);
    return { before: asText(before), after: asText(after) };
  },
  dropAside: (home: string, path: string, id: string) => {
    const real = realInHome(home, path);
    requireNotTopics(home, path, real);
    dropAside(home, real, id);
  },
  /** Settles a save of this file that was cut in half. */
  finish: (home: string, path: string) => {
    const real = realInHome(home, path);
    requireNotTopics(home, path, real);
    finishSave(home, real);
  },
  create: (home: string, path: string, kind: "file" | "folder") => {
    const entry = entryInHome(home, path);
    requireNotTopics(home, entry);
    createEntry(entry, kind);
    return { path: entry };
  },
  move: (home: string, from: string, to: string) => {
    const [a, b] = [entryInHome(home, from), entryInHome(home, to)];
    requireNotTopics(home, a, b);
    moveIfFree(a, b);
    return { path: b };
  },
  copy: (home: string, from: string, to: string) => {
    const [a, b] = [entryInHome(home, from), entryInHome(home, to)];
    requireNotTopics(home, a, b);
    copyWhole(home, a, b);
    return { path: b };
  },
  sweepCopies: (home: string) => sweepCopies(home),
  /** The entry the Trash will take: it must be there, and it is never the home folder. */
  entry: (home: string, path: string) => {
    const entry = entryInHome(home, path);
    lstatSync(entry);
    requireNotTopics(home, entry);
    return entry;
  },
  restore: (home: string, trashed: string, original: string) => {
    moveIfFree(trashed, entryInHome(home, original));
    // The desktops of Linux keep a card beside each item, which the Trash wrote: left there, it names an item that is gone.
    if (basename(dirname(trashed)) === "files") rmSync(join(dirname(dirname(trashed)), "info", `${basename(trashed)}.trashinfo`), { force: true });
  },
  /** What the index answered, kept only where the boundary agrees and the entry is still there. */
  found: (home: string, folder: string, paths: string[]) => {
    const root = realpathSync(home);
    const within = realInHome(home, folder);
    const out: FoundEntry[] = [];
    for (const path of paths) {
      if (out.length >= FOUND_MAX) break;
      if (!isInsideDir(path, within)) continue;
      try {
        const entry = entryInHome(home, path);
        const seen = describeEntry(root, dirname(entry), basename(entry));
        if (seen && !leadsToTopics(entry, seen)) out.push({ ...seen, folder: dirname(entry) });
      } catch { /* out of bounds or gone since it was indexed */ }
    }
    return out;
  },
  walk: (home: string, folder: string, q: string) => walkForName(realpathSync(home), realInHome(home, folder), q, HEAVY_DIRS),
};

export type HomeDiskOps = typeof OPS;
export type HomeDiskOp = keyof HomeDiskOps;
export type HomeDiskAnswer = { ok: true; value: unknown } | { ok: false; code: HomeFileCode; detail?: string };

export function performHomeOp(op: HomeDiskOp, args: unknown[]): HomeDiskAnswer {
  try {
    return { ok: true, value: (OPS[op] as (...a: unknown[]) => unknown)(...args) };
  } catch (error) {
    const known = asHomeFileError(error);
    return { ok: false, code: known.code, ...(known.detail ? { detail: known.detail } : {}) };
  }
}
