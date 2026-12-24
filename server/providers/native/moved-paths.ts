/**
 * Where `ln -s` and `mv` put things earlier in the SAME command: the disk does
 * not show it yet when the command is judged, so a later delete under one of
 * those places is judged on what it will really reach.
 */

import { lstatSync, statSync } from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";

/**
 * A delete behind more moves than this is refused unread: each move is judged
 * against the ones before it, so the cost doubles with every one.
 */
export const MAX_MOVES = 12;

/** `dest` will lead to (`link`) or hold what is at `src` now; `src` is null when nobody can tell what. */
export type Move = { dest: string; src: string | null; link: boolean; prefix?: string };

/**
 * A name only partly known (`/tmp/b-$ID`, `src/*`) is written `dir/pre*`: it is
 * somewhere in `dir`, starting with `pre`. As a destination it gives `prefix`.
 */
function unnamed(path: string): boolean {
  return basename(path).endsWith("*");
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The moves of one `mv` or `ln`; `values` are its words, null where not literal. */
export function movesOf(name: "mv" | "ln", values: (string | null)[], cwd: string | null, fed: boolean): Move[] {
  let symbolic = false;
  let into: string | null | undefined;
  let optionsOver = false;
  const operands: (string | null)[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v === null || optionsOver || v.length < 2 || !v.startsWith("-")) { operands.push(v); continue; }
    if (v === "--") { optionsOver = true; continue; }
    if (v.startsWith("--")) {
      const [option, value] = v.slice(2).split("=", 2) as [string, string | undefined];
      if ("symbolic".startsWith(option) && option.length > 1) symbolic = true;
      if ("target-directory".startsWith(option)) into = value ?? values[++i] ?? null;
      continue;
    }
    for (let k = 1; k < v.length; k++) {
      if (v[k] === "s") symbolic = true;
      if (v[k] === "S" || v[k] === "t") {
        const value = v.slice(k + 1) || values[++i] || null;
        if (v[k] === "t") into = value;
        break;
      }
    }
  }
  // A hard link removes nothing when it goes.
  if (name === "ln" && !symbolic) return [];
  const link = name === "ln";
  // `ln -s target` alone makes the link in the current folder.
  const last = into !== undefined ? into : link && operands.length === 1 ? "." : operands.pop();
  const absolute = (path: string, from: string | null) => (isAbsolute(path) ? resolve(path) : from ? resolve(from, path) : null);
  const target = last === null || last === undefined ? null : absolute(last, cwd);
  if (target === null) return [];
  const partial = unnamed(target) ? { prefix: basename(target).slice(0, -1) } : {};
  const folder = unnamed(target) ? dirname(target) : target;
  const asFolder = !unnamed(target) && (into !== undefined || operands.length > 1 || last!.endsWith("/") || isFolder(target));
  if (fed) return [{ dest: folder, src: null, link, ...partial }];
  return operands.map((source) => {
    const dest = asFolder && source !== null && !unnamed(source) && isFolder(folder) ? join(folder, basename(source)) : folder;
    // A relative link target is read from the folder that holds the link.
    const src = source === null || source.includes("{}") ? null : absolute(source, link ? dirname(dest) : cwd);
    return { dest, src, link, ...partial };
  });
}

/** True when `path` is strictly inside `folder`. */
function below(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The paths a delete of `abs` also reaches through `move`, or an empty list.
 * `follow` is a delete that goes through a link written as the target itself.
 */
export function reachedThrough(move: Move, abs: string, follow: boolean): (string | null)[] {
  if (move.prefix !== undefined && below(abs, move.dest)) {
    // What was moved is one entry of `dest`: only a path through a name it can have reaches it.
    const [first, ...rest] = relative(move.dest, abs).split(sep);
    if (!first!.startsWith(move.prefix) || (move.link && rest.length === 0 && !follow)) return [];
    return [move.src === null ? null : join(move.src, ...rest)];
  }
  if (below(abs, move.dest) || (abs === move.dest && (!move.link || follow))) {
    return [move.src === null ? null : join(move.src, relative(move.dest, abs))];
  }
  // Removing a folder above a moved thing removes it; above a link it removes only the link.
  return !move.link && below(move.dest, abs) ? [move.src] : [];
}

export function missing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch {
    return true;
  }
}

/** Whether an earlier link or move of the command already holds something at `path`, which the disk does not show yet. */
export function heldByMove(path: string, moves: Move[]): boolean {
  if (moves.length > MAX_MOVES) return true;
  return moves.some((move, i) =>
    reachedThrough(move, path, true).some((src) => {
      // An unknown name is looked for as its folder.
      const at = src?.replace(/\/[^/]*\*(?=\/|$)/g, "");
      return at === undefined || !missing(at) || heldByMove(at, moves.slice(0, i));
    }),
  );
}
