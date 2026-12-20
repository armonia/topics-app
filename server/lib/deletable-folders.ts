/**
 * The «folders agents may delete» setting (card 047a51be): path prefixes under
 * which a native agent may `rm -r`, also through `ssh <host> rm -r`. It is a
 * widening of what an agent may do, so every entry is judged by path alone and
 * one bad entry refuses the whole value. Refused: relative paths, `..`, shell
 * metacharacters, the filesystem root, the home folder, any folder that
 * contains the home or the worktree root.
 */
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/** Why an entry is refused. */
export type DeletableFolderRefusal = "relative" | "traversal" | "unsafe-chars" | "filesystem-root" | "home" | "contains-home" | "contains-worktree-root";

export interface DeletableFolderFacts {
  home?: string;
  worktreeRoot?: string | null;
}

/** Characters the remote shell reads as syntax, plus whitespace and control characters. */
const UNSAFE = /[\s\0-\x1f;<>|&`$"'\*?[\]{}()!#~]/;

/** Windows entries (`C:/x`) use the win32 flavour, everything else the POSIX one. */
const WIN_ABSOLUTE = /^[A-Za-z]:[\/]/;

function flavourOf(entry: string): typeof posix | typeof win32 {
  return WIN_ABSOLUTE.test(entry) ? win32 : posix;
}

/** `a` equals `b` or sits under it. */
function within(P: typeof posix | typeof win32, a: string, b: string): boolean {
  const x = P === win32 ? a.toLowerCase() : a;
  const y = P === win32 ? b.toLowerCase() : b;
  const base = y.endsWith(P.sep) ? y : y + P.sep;
  return x === y || x.startsWith(base);
}

/** The canonical entry (no trailing slash) or the reason it is refused. */
export function judgeDeletableFolder(raw: string, facts: DeletableFolderFacts = {}): { folder: string } | { refusal: DeletableFolderRefusal } {
  const entry = raw.trim();
  const P = flavourOf(entry);
  if (!entry || !(entry.startsWith("/") || WIN_ABSOLUTE.test(entry))) return { refusal: "relative" };
  if (entry.split(/[\/]/).includes("..")) return { refusal: "traversal" };
  // The drive colon of a Windows entry is the only `:` that is not syntax here.
  if (UNSAFE.test(P === win32 ? entry.slice(2) : entry)) return { refusal: "unsafe-chars" };
  const abs = P.resolve(entry);
  if (P.dirname(abs) === abs) return { refusal: "filesystem-root" };
  const home = P.resolve(facts.home ?? homedir());
  // Only a home written in the entry's own flavour can be compared with it.
  const homeComparable = P.isAbsolute(facts.home ?? homedir()) && (P === win32 || (facts.home ?? homedir()).startsWith("/"));
  if (homeComparable) {
    if (P === win32 ? abs.toLowerCase() === home.toLowerCase() : abs === home) return { refusal: "home" };
    if (within(P, home, abs)) return { refusal: "contains-home" };
  }
  const wt = facts.worktreeRoot;
  if (wt && P.isAbsolute(wt) && (P === win32 || wt.startsWith("/")) && within(P, P.resolve(wt), abs)) return { refusal: "contains-worktree-root" };
  return { folder: abs };
}

/** The entries of a typed or stored value: one per line or comma separated. */
export function splitDeletableFolders(raw: string | null | undefined): string[] {
  return (raw ?? "").split(/[\n,]/).map((p) => p.trim()).filter(Boolean);
}

/**
 * The value to store (entries joined by newlines), or null when the list is
 * empty or any entry is refused: one bad entry never writes the good ones.
 */
export function normalizeDeletableFolders(raw: string, facts: DeletableFolderFacts = {}): string | null {
  const entries = splitDeletableFolders(raw);
  if (entries.length === 0) return null;
  const folders: string[] = [];
  for (const e of entries) {
    const j = judgeDeletableFolder(e, facts);
    if ("refusal" in j) return null;
    folders.push(j.folder);
  }
  return [...new Set(folders)].join("\n");
}

/** True when `next` holds an entry that `prev` did not already allow (a widening). */
export function widensDeletableFolders(prev: string | null, next: string | null): boolean {
  const before = splitDeletableFolders(prev).map((p) => flavourOf(p).resolve(p));
  return splitDeletableFolders(next).some((n) => {
    const P = flavourOf(n);
    const abs = P.resolve(n);
    return !before.some((b) => within(flavourOf(b), abs, b));
  });
}
