/**
 * The files of a project as one flat list (`GET /api/files/flat`): quick open,
 * the new tab and the `@` menu. In a git checkout what git tracks comes first,
 * so the cap never costs a tracked file to make room for one that is not, and
 * an ignored folder is never read. Elsewhere the folder is walked. Mirrored in
 * Rust (`native/server-files/src/flat.rs`).
 */
import type { Dirent } from "node:fs";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { isOwnGitRoot } from "../../scripts/lib/git/git-own-root";
import { isProtectedFromWalk, protectedDirExcludes } from "./protected-app-data";
import { runGit } from "../../scripts/lib/git/run-git";
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";

const DEFAULT_EXCLUDES = ["node_modules", ".git", ".next", "dist", "build", ".DS_Store", "__pycache__", ".cache", ".turbo", ".vercel", ".output", "coverage", ".nyc_output", ".parcel-cache", "target", ".backups"];

export interface FlatList {
  files: string[];
  /** The cap left files out: the list must not read as whole. */
  truncated: boolean;
}

/** Full once it holds one more than asked: that one is what says it was cut. */
interface Collect {
  root: string;
  max: number;
  files: Set<string>;
}

const full = (c: Collect): boolean => c.files.size > c.max;
const under = (c: Collect, path: string): string => relative(c.root, path).split(sep).join("/");

function walkExcludes(dir: string): Set<string> {
  const excludes = new Set(DEFAULT_EXCLUDES);
  try {
    const rules = join(dir, ".gitignore");
    if (existsSync(rules)) {
      for (const line of readFileSync(rules, "utf-8").split("\n")) {
        const clean = line.trim().replace(/\/$/, "").replace(/^\//, "");
        if (clean && !clean.startsWith("#")) excludes.add(clean);
      }
    }
  } catch { /* a missing or unreadable .gitignore only means no extra ignore patterns */ }
  return excludes;
}

async function walk(c: Collect, dir: string, excludes: Set<string>): Promise<void> {
  if (full(c)) return;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    // The ROOT directory must surface a real failure, not look like an empty
    // project; a nested one this process cannot read is skipped.
    if (dir === c.root) throw err;
    return;
  }
  for (const entry of entries) {
    if (full(c)) return;
    if (excludes.has(entry.name)) continue;
    let skip = false;
    for (const pattern of excludes) {
      if (pattern.startsWith("*.") && entry.name.endsWith(pattern.slice(1))) { skip = true; break; }
      if (pattern.endsWith("*") && entry.name.startsWith(pattern.slice(0, -1))) { skip = true; break; }
    }
    if (skip) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Other apps' data (`lib/protected-app-data.ts`): this walk has no depth
      // limit, so from HOME or ~/Library it would read straight into Containers
      // and make macOS ask for access.
      if (!isProtectedFromWalk(path, c.root)) await walk(c, path, excludes);
    } else if (entry.isFile()) {
      c.files.add(under(c, path));
    }
  }
}

const real = (path: string): string => {
  try { return realpathSync(path); } catch { return path; }
};

/** Git's lists answer for `dir`: it is inside a checkout that does not ignore it, and not a whole home. */
async function gitAnswersFor(dir: string): Promise<boolean> {
  const home = real(process.env.HOME || homedir());
  const at = real(dir);
  if (home === at || home.startsWith(at.endsWith(sep) ? at : at + sep)) return false;
  if (!(await isOwnGitRoot(dir, { strict: false }))) return false;
  return (await runGit(dir, ["check-ignore", "-q", "."], { timeoutMs: SPAWN_TIMEOUT.query })).code === 1;
}

async function gitList(dir: string, args: string[]): Promise<string[] | null> {
  const r = await runGit(dir, ["ls-files", "-z", ...args], { timeoutMs: SPAWN_TIMEOUT.query });
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : null;
}

/** A checkout inside the listing (a submodule, a nested repo) is listed by its own git. */
async function collect(c: Collect, dir: string): Promise<void> {
  if (full(c)) return;
  const own = dir === c.root || existsSync(join(dir, ".git"));
  const tracked = own && (dir !== c.root || await gitAnswersFor(dir)) ? await gitList(dir, ["-s"]) : null;
  const gone = tracked && await gitList(dir, ["-d"]);
  // Git walks untracked folders itself: the protected ones are named to it as well.
  const others = gone && await gitList(dir, ["-o", "--exclude-standard", ...protectedDirExcludes(dir).map((name) => `--exclude=${name}`)]);
  if (!tracked || !gone || !others) return walk(c, dir, walkExcludes(dir));
  const deleted = new Set(gone);
  const checkouts: string[] = [];
  for (const entry of tracked) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    // 160000 is a submodule; 120000 a symlink, which this list never followed.
    if (entry.startsWith("160000")) checkouts.push(path);
    else if (!entry.startsWith("120000") && !deleted.has(path)) add(c, dir, path);
  }
  const excluded = new Set(DEFAULT_EXCLUDES);
  for (const path of others) {
    if (path.split("/").some((part) => excluded.has(part))) continue;
    if (path.endsWith("/")) checkouts.push(path.slice(0, -1));
    // Git names an untracked symlink as it names a file: only files are listed.
    else if (isPlainFile(join(dir, path))) add(c, dir, path);
  }
  for (const path of checkouts) await collect(c, join(dir, path));
}

function isPlainFile(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

function add(c: Collect, dir: string, path: string): void {
  if (!full(c)) c.files.add(under(c, join(dir, path)));
}

export async function listFlatFiles(root: string, max: number): Promise<FlatList> {
  const c: Collect = { root, max, files: new Set() };
  await collect(c, root);
  const files = [...c.files];
  return { files: files.slice(0, max), truncated: files.length > max };
}
