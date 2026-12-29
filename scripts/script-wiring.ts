/**
 * Three questions about the files under `scripts/`, asked by `check:gates-orfani`:
 *
 *   1. does somebody name every program? A program counts as named when its name
 *      is in the CODE of another file (package.json, a workflow, any source
 *      file) or in the list of commands typed by hand (`scripts/hand-run.md`).
 *      A comment, a test and a document name a program without using it;
 *   2. does every folder stay under the size threshold?
 *   3. does every path called from outside the repository still exist?
 *
 * WHY. On 28/12 `scripts/` held 380 loose programs, and nothing told a tool in
 * use from a probe written once for a delivery and forgotten.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { stripComments } from "./lib/strip-comments";

export const HAND_RUN_LIST = "scripts/hand-run.md";
export const FOLDER_LIMIT = 40;

/**
 * Folders still over the limit, each with the number of direct files it may
 * hold today. The number only goes down; the entry goes when the folder is
 * under `FOLDER_LIMIT`. `scripts` waits for the move into folders by purpose,
 * which starts when fewer than 5 open pull requests touch it.
 */
export const FOLDER_CEILINGS: Record<string, number> = { scripts: 562 };

/** Programs started by a pattern, so no file spells their name out. */
export const STARTED_BY_PATTERN: { files: RegExp; starter: string }[] = [
  { files: /^scripts\/ops\/[^/]+-test\.sh$/, starter: ".github/workflows/ops.yml" },
  // Every file of the folder is installed as a hook, then started by git.
  { files: /^scripts\/git-hooks\/[^./]+(-[^./]+)*$/, starter: "scripts/install-graphify-hooks.sh" },
];

/**
 * Paths that callers outside this repository run (the owner's Mac: launchd jobs,
 * cron, shells). A file moved away from here leaves a forwarder at this path
 * until its caller has changed; the entry goes only then.
 */
export const CALLED_FROM_OUTSIDE: string[] = [
  "scripts/backup-restore-check.ts",
  "scripts/bench/cloud-vs-local/run.sh",
  "scripts/build-client-publish.ts",
  "scripts/build-client.ts",
  "scripts/bump-version.sh",
  "scripts/check-expiring-quota.ts",
  "scripts/ci-permanent-reserve.sh",
  "scripts/ci-queue-report.ts",
  "scripts/db-snapshot.ts",
  "scripts/disk-budget-check.ts",
  "scripts/gen-changelog.mjs",
  "scripts/heavy-slot.ts",
  "scripts/install-db-snapshot.ts",
  "scripts/light-placement.sh",
  "scripts/lint.ts",
  "scripts/ops/jcode-log-expire-test.sh",
  "scripts/ops/rotate-logs.sh",
  "scripts/pinned-bun.sh",
  "scripts/release-run-dir.sh",
  "scripts/release.sh",
  "scripts/server-engine.ts",
  "scripts/server-program-key.sh",
  "scripts/server-program.ts",
  "scripts/server-reload-gate.sh",
  "scripts/server-watch.sh",
  "scripts/slot.ts",
  "scripts/start-prod.sh",
  "scripts/test-touched.ts",
  "scripts/typecheck-server.ts",
  "scripts/ui-docs/build.mjs",
  "scripts/worktree-orphans.ts",
];

const PROGRAM = /\.(tsx?|[cm]?js|sh|bash|py)$/;
/** A program file name spelled in a text. */
const FILE_NAME = /[\w.-]*\.(?:tsx?|[cm]?js|sh|bash|py)(?![\w-])/g;
const RELATIVE_IMPORT = /["'](\.{1,2}\/[^"'\s]*)["']/g;
/** Found by name by `bun test`: nobody has to spell them out. */
const BUN_TEST = /\.test\.(tsx?|[cm]?js)$/;
/** A test, or anything under a test tree: it exercises a program, it does not use it. */
const TEST_FILE = /(\.(test|spec|mutants)\.|-test\.)[a-z]+$/;
/** Test support: here the test that names the program is its user. */
const TEST_SUPPORT = /\.fixture\.|[.-]test-lib\.|(^|\/)testdata\//;
/** Text that talks about a script without starting it. */
const PROSE = /\.(md|mdx|snap|lock|json)$|^(docs|openspec)\//i;
const BINARY = /\.(png|jpe?g|gif|webp|ico|icns|woff2?|ttf|mp4|webm|mov|wav|mp3|zip|zst|gz|wasm|db|pdf)$/i;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stemOf = (path: string) => basename(path).replace(/\.[^.]+$/, "");

export function isProgram(path: string, read: (p: string) => string): boolean {
  if (PROGRAM.test(path)) return true;
  return !basename(path).includes(".") && read(path).startsWith("#!");
}

/** The programs under `scripts/` that nothing names. */
export function unnamedPrograms(files: string[], read: (p: string) => string): string[] {
  const programs = files.filter((f) => f.startsWith("scripts/") && !BUN_TEST.test(f) && isProgram(f, read));
  const sources = files.filter(
    (f) => f === "package.json" || f === HAND_RUN_LIST || (!PROSE.test(f) && !BINARY.test(f)),
  );
  // Stripped only for the files that mention the name at all: most never do.
  const stripped = new Map<string, string>();
  const codeOf = (f: string) => {
    let code = stripped.get(f);
    if (code === undefined) stripped.set(f, (code = f === HAND_RUN_LIST ? read(f) : stripComments(f, read(f))));
    return code;
  };
  // Which files could name which program, so each one is matched only there:
  // by its file name, by the stem of a relative import, or, for a program with
  // no extension, by plain search.
  const texts = new Map<string, string>();
  const spelledIn = new Map<string, Set<string>>();
  const bareNames = programs.map((p) => basename(p)).filter((b) => !b.includes("."));
  const note = (word: string, file: string) => {
    let at = spelledIn.get(word);
    if (!at) spelledIn.set(word, (at = new Set()));
    at.add(file);
  };
  for (const file of sources) {
    const text = read(file);
    texts.set(file, text);
    for (const word of text.match(FILE_NAME) ?? []) note(word, file);
    for (const [, specifier] of text.matchAll(RELATIVE_IMPORT)) note(basename(specifier!).replace(/\.js$/, ""), file);
    for (const word of bareNames) if (text.includes(word)) note(word, file);
  }
  return programs.filter((program) => {
    if (STARTED_BY_PATTERN.some((p) => p.files.test(program))) return false;
    const name = new RegExp(`(?<![\\w.-])${escape(basename(program))}(?![\\w-])`);
    // An import leaves the extension out: `from "./footprint-growth"`.
    const imported = /\.(tsx?|[cm]?js)$/.test(program)
      ? new RegExp(`["']\\.{1,2}/(?:[^"'\\s]*/)?${escape(stemOf(program))}(?:\\.js)?["']`)
      : null;
    const candidates = new Set([
      ...(spelledIn.get(basename(program)) ?? []),
      ...(imported ? (spelledIn.get(stemOf(program)) ?? []) : []),
    ]);
    return ![...candidates].some((file) => {
      if (file === program || (!TEST_SUPPORT.test(program) && TEST_FILE.test(file))) return false;
      const text = texts.get(file)!;
      // Stripping costs more than matching, so it follows a match on the raw text.
      if (!name.test(text) && imported?.test(text) !== true) return false;
      return name.test(codeOf(file)) || imported?.test(codeOf(file)) === true;
    });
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

/** Paths called from outside that no longer answer. */
export function missingOutsidePaths(files: string[], paths: string[] = CALLED_FROM_OUTSIDE): string[] {
  const tracked = new Set(files);
  return paths
    .filter((path) => !tracked.has(path))
    .map((path) => `${path} is called from outside the repository and is gone: leave a forwarder at that path`);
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
    ...missingOutsidePaths(files),
  ];
}
