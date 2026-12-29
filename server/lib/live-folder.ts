/**
 * What is inside the live folder, the one the production server runs from, and
 * the refusal of a file tool that would write there. Rust twin:
 * `native/turn-host/src/live_checkout.rs`.
 *
 * `livePlace` and `evaluateFileWrite` are self-contained ON PURPOSE: the hook
 * script carries their source text (see `live-checkout-branch-guard.ts`).
 */

import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";

/** The four questions asked of the file system. */
export interface GuardDisk {
  /** The target of a symbolic link, null for anything else. */
  link(path: string): string | null;
  /** The identity of what `path` leads to (device and inode), null when missing. */
  id(path: string): string | null;
  isDir(path: string): boolean;
  read(path: string): string | null;
}

export interface LivePlace {
  /** The folder as the kernel walks it; null when the links never end. */
  resolve(path: string): string | null;
  /** True when `path` is in the folder `root`, linked worktrees excepted. In doubt, true. */
  inside(path: string, root: string): boolean;
  /** The nearest folder at or above `dir` holding a `.git`. */
  top(dir: string): string | null;
  /** True when the folder `root` can be told apart from the others. */
  known(root: string): boolean;
  isDir(path: string): boolean;
  join(base: string, tail: string): string;
}

export function nodeDisk(fs: {
  lstatSync: typeof lstatSync; readlinkSync: typeof readlinkSync; statSync: typeof statSync; readFileSync: typeof readFileSync;
}): GuardDisk {
  const stat = (path: string) => {
    try { return fs.statSync(path, { bigint: true }); } catch { return null; }
  };
  return {
    link: (path) => {
      try { return fs.lstatSync(path).isSymbolicLink() ? String(fs.readlinkSync(path)) : null; } catch { return null; }
    },
    id: (path) => {
      const s = stat(path);
      return s ? `${s.dev}:${s.ino}` : null;
    },
    isDir: (path) => !!stat(path)?.isDirectory(),
    read: (path) => {
      try { return fs.readFileSync(path, "utf-8"); } catch { return null; }
    },
  };
}

export const NODE_DISK: GuardDisk = nodeDisk({ lstatSync, readlinkSync, statSync, readFileSync });

export function livePlace(disk: GuardDisk): LivePlace {
  const windows = process.platform === "win32";
  // Windows puts `\\?\` on a canonical path, and Git Bash spells a drive `/c/x`.
  const native = (p: string): string => (windows
    ? p.replace(/^[\\/]{2}\?[\\/]UNC(?=[\\/])/i, "/").replace(/^[\\/]{2}\?[\\/]/, "").replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:")
    : p);
  const isAbsolute = (p: string): boolean => /^([a-zA-Z]:)?[\\/]/.test(p);
  const join = (base: string, tail: string): string =>
    (isAbsolute(native(tail)) ? native(tail) : `${base.replace(/[\\/]+$/, "")}/${tail}`);
  const split = (p: string): string[] => p.split(windows ? /[\\/]/ : "/");
  const resolve = (path: string): string | null => {
    const full = native(path);
    // A network share keeps both its leading separators.
    const drive = full.match(/^[a-zA-Z]:/)?.[0] ?? (windows && /^[\\/]{2}/.test(full) ? "/" : "");
    const todo = split(full.slice(drive.length));
    let done: string[] = [];
    let hops = 0;
    while (todo.length) {
      const part = todo.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") { done.pop(); continue; }
      const target = disk.link(`${drive}/${[...done, part].join("/")}`);
      if (target === null) { done.push(part); continue; }
      if (++hops > 40) return null;
      const to = native(target);
      if (isAbsolute(to)) done = [];
      todo.unshift(...split(to.replace(/^[a-zA-Z]:/, "")));
    }
    return `${drive}/${done.join("/")}`;
  };
  const parent = (p: string): string => p.replace(/\/[^/]*$/, "") || "/";
  // A `.git` FILE that points into `worktrees/`: a checkout with a HEAD and an index of its own.
  const linked = (dir: string): boolean =>
    /^gitdir:.*[\\/]worktrees[\\/][^\\/\r\n]+[\\/]?\s*$/.test(disk.read(`${dir.replace(/\/$/, "")}/.git`) ?? "");
  const identity = (root: string): string | null => {
    const rootPath = resolve(root);
    return rootPath === null ? null : disk.id(rootPath);
  };
  const inside = (path: string, root: string): boolean => {
    const wanted = identity(root);
    if (wanted === null) return true;
    let at = resolve(path);
    if (at === null) return true;
    for (;;) {
      // By identity: case and any other spelling the file system accepts are the same folder.
      if (disk.id(at) === wanted) return true;
      if (linked(at)) return false;
      const up = parent(at);
      if (up === at || /^[a-zA-Z]:$/.test(at)) return false;
      at = up;
    }
  };
  const top = (dir: string): string | null => {
    let at = resolve(dir);
    while (at !== null) {
      const dotGit = `${at.replace(/\/$/, "")}/.git`;
      if (disk.id(dotGit) !== null) return at;
      const up = parent(at);
      if (up === at) return null;
      at = up;
    }
    return null;
  };
  return { resolve, inside, top, known: (root) => identity(root) !== null, isDir: (p) => disk.isDir(native(p)), join };
}

/** Why a file tool must not write `path`: it is in the live folder `liveRoot`. */
export function evaluateFileWrite(input: { path: unknown; cwd: string; liveRoot: string }, place: LivePlace): string | null {
  if (!input.liveRoot) return null;
  if (!place.known(input.liveRoot)) {
    return `Refused: the live checkout ${input.liveRoot} cannot be identified on this machine, so nothing can be told apart from it. Report it instead of retrying.`;
  }
  const tail = "Work in your own worktree (the working directory you were started in).";
  if (typeof input.path !== "string" || !input.path) return `Refused: no path to check against the live checkout. ${tail}`;
  const path = input.path.replace(/^~(?=$|[\\/])/, process.env.HOME ?? "~");
  if (!place.inside(place.join(input.cwd, path), input.liveRoot)) return null;
  return `Refused: ${input.path} is inside the live checkout the Topics server runs from. ${tail}`;
}
