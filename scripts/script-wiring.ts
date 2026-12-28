/**
 * Two questions about the files under `scripts/`, asked by `check:gates-orfani`:
 *
 *   1. does somebody name every program? A program counts as named when another
 *      file that is not its own test or documentation mentions it: package.json,
 *      a workflow, any source file, or the list of commands typed by hand
 *      (`scripts/hand-run.md`);
 *   2. does every folder stay under the size threshold?
 *
 * WHY. On 28/12 `scripts/` held 380 loose programs, and nothing told a tool in
 * use from a probe written once for a delivery and forgotten.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const HAND_RUN_LIST = "scripts/hand-run.md";
export const FOLDER_LIMIT = 40;

/**
 * Folders still over the limit, each with the number of direct files it may
 * hold today. The number only goes down; the entry goes when the folder is
 * under `FOLDER_LIMIT`. `scripts` waits for the move into folders by purpose,
 * which starts when fewer than 5 open pull requests touch it.
 */
export const FOLDER_CEILINGS: Record<string, number> = { scripts: 561 };

/** Programs started by a pattern, so no file spells their name out. */
export const STARTED_BY_PATTERN: { files: RegExp; starter: string }[] = [
  { files: /^scripts\/ops\/[^/]+-test\.sh$/, starter: ".github/workflows/ops.yml" },
];

const PROGRAM = /\.(tsx?|[cm]?js|sh|bash|py)$/;
/** Found by name by `bun test`: nobody has to spell them out. */
const BUN_TEST = /\.test\.(tsx?|[cm]?js)$/;
/** Text that talks about a script without starting it. */
const PROSE = /\.(md|mdx|snap|lock|json)$|^(docs|openspec)\//i;
const BINARY = /\.(png|jpe?g|gif|webp|ico|icns|woff2?|ttf|mp4|webm|mov|wav|mp3|zip|zst|gz|wasm|db|pdf)$/i;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stemOf = (path: string) => basename(path).replace(/\.[^.]+$/, "");

export function isProgram(path: string, read: (p: string) => string): boolean {
  if (PROGRAM.test(path)) return true;
  return !basename(path).includes(".") && read(path).startsWith("#!");
}

/** The sibling test or mutation run of a program does not count as a user of it. */
function isOwnTest(program: string, other: string): boolean {
  if (dirname(program) !== dirname(other)) return false;
  const stem = escape(stemOf(program));
  return new RegExp(`^${stem}(\\.test|-test|\\.mutants)\\.[a-z]+$`).test(basename(other));
}

/** The programs under `scripts/` that nothing names. */
export function unnamedPrograms(files: string[], read: (p: string) => string): string[] {
  const programs = files.filter((f) => f.startsWith("scripts/") && !BUN_TEST.test(f) && isProgram(f, read));
  const sources = files.filter(
    (f) => f === "package.json" || f === HAND_RUN_LIST || (!PROSE.test(f) && !BINARY.test(f)),
  );
  const texts = sources.map((f) => [f, read(f)] as const);
  return programs.filter((program) => {
    if (STARTED_BY_PATTERN.some((p) => p.files.test(program))) return false;
    const name = new RegExp(`(?<![\\w.-])${escape(basename(program))}(?![\\w-])`);
    // An import leaves the extension out: `from "./footprint-growth"`.
    const imported = /\.(tsx?|[cm]?js)$/.test(program)
      ? new RegExp(`["']\\.{1,2}/(?:[^"'\\s]*/)?${escape(stemOf(program))}(?:\\.js)?["']`)
      : null;
    return !texts.some(
      ([file, text]) =>
        file !== program && !isOwnTest(program, file) && (name.test(text) || imported?.test(text) === true),
    );
  });
}

/** One line for each folder under `scripts/` that holds too many files. */
export function crowdedFolders(files: string[], ceilings: Record<string, number> = FOLDER_CEILINGS): string[] {
  const count = new Map<string, number>();
  for (const f of files) {
    if (f.startsWith("scripts/")) count.set(dirname(f), (count.get(dirname(f)) ?? 0) + 1);
  }
  const out: string[] = [];
  for (const [folder, n] of [...count].sort(([a], [b]) => a.localeCompare(b))) {
    const limit = ceilings[folder] ?? FOLDER_LIMIT;
    if (n > limit) out.push(`${folder}/ holds ${n} files, the limit is ${limit}: put the new one in a folder by purpose`);
  }
  return out;
}

/** Rows of the hand-run list whose path no longer exists. */
export function staleHandRunRows(files: string[], list: string): string[] {
  const tracked = new Set(files);
  return [...list.matchAll(/^\| `(scripts\/[^`]+)`/gm)]
    .map((m) => m[1]!)
    .filter((path) => !tracked.has(path))
    .map((path) => `${HAND_RUN_LIST} names ${path}, which does not exist: remove the row`);
}

/** Every finding on the checkout at `root`; empty when `scripts/` is in order. */
export function scriptWiringProblems(root: string): string[] {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.status !== 0) throw new Error(`git ls-files exited ${listed.status}: nothing measured`);
  const cache = new Map<string, string>();
  const read = (path: string) => {
    let text = cache.get(path);
    if (text === undefined) {
      try {
        text = readFileSync(join(root, path), "utf8");
      } catch {
        text = ""; // deleted in the working tree, or a submodule
      }
      cache.set(path, text);
    }
    return text;
  };
  // A file removed but not yet staged is still in the index.
  const files = listed.stdout.split("\0").filter((f) => f && Bun.file(join(root, f)).size > 0);
  return [
    ...unnamedPrograms(files, read).map(
      (p) => `${p} is named by nobody: call it, delete it, or write in ${HAND_RUN_LIST} who types it and when`,
    ),
    ...crowdedFolders(files),
    ...staleHandRunRows(files, read(HAND_RUN_LIST)),
  ];
}
