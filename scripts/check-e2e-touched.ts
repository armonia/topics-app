#!/usr/bin/env bun
/**
 * scripts/check-e2e-touched.ts - the E2E specs of what THIS branch changed.
 *
 * WHY IT EXISTS
 * The six delivery gates (typecheck, lint, check:deadcode, check:emdash,
 * check:migrations, test:unit) contain no end-to-end test, and a land is a
 * LOCAL merge: it never passes through the CI workflow that runs the PR tier of
 * the suite. So a card can be green on every gate, land on main, and break e2e
 * tests that nobody sees until the nightly at 4am. On 27/08 three cards landed
 * that way and the nightly came back with six reds; two of them were a rule and
 * a list changed on one surface only, which is exactly what an e2e test is for.
 *
 * Running the whole suite as a gate is not an option (about twenty minutes, and
 * a gate that costs twenty minutes gets switched off the first day). So this
 * runs the specs that have something to do with what the branch TOUCHED, and
 * nothing else.
 *
 * HOW THE SPECS ARE CHOSEN, and why nothing is written by hand here
 * A hand-kept map of "file -> spec" would be a fourth list to keep aligned, the
 * very defect that produced two of the six reds. Everything is derived:
 *
 *   1. a changed file UNDER tests/e2e that is itself a spec: it runs;
 *   2. a changed source file exporting testids (`data-testid="x"`, `testId:
 *      'x'`, and the static prefix of a template literal like
 *      `pane-add-menu-${type}`): every spec mentioning one of those strings
 *      runs;
 *   3. a changed source file IMPORTED by a spec (by module basename): that
 *      spec runs.
 *
 * WHAT IT DOES NOT CATCH, said out loud: a spec that measures a surface without
 * naming any of its testids (it asks the DOM for `role="tree"`, say) is not
 * linked to the file that draws it. This gate narrows the window, it does not
 * close it; the nightly stays the full measurement.
 *
 * EXIT CODES
 *   0  no related spec, or all the related specs are green
 *   1  a related spec is red
 *   2  the selection could not be made (no git, no base branch to diff against,
 *      or no merge base with it, as in a one-commit-deep checkout)
 *
 * WHERE THE BUNDLE COMES FROM
 * In the main checkout `public/` is kept fresh by the client watcher and the
 * global-setup waits for it: that contract is untouched. A worktree has no
 * watcher: its `public/` is whatever the last land committed, older than the
 * branch's own client changes, and the global-setup would wait ninety seconds
 * for a freshness that never comes. So outside the main checkout the gate
 * BUILDS the bundle itself, into a directory of its own, and hands it over
 * through `TOPICS_E2E_BUNDLE_DIR` (see `ownBundleDir`). That is what lets the
 * board run this as a delivery check in the agent's worktree - the place where
 * the eleven e2e reds of 2026-09-06 would have been caught, one card at a time,
 * instead of all together in the nightly.
 *
 * WHERE IT RUNS SINCE 15/09/2026
 * Not in a board worktree any more. Run there as the sixth delivery check, it
 * made agents download Chromium onto the owner's Mac, where no Chromium may
 * live. The board now reads the pull request CI instead
 * (server/services/ci-evidence.ts, KANBAN-84), and this script is what the
 * `e2e (0)` job runs. On a Mac outside GitHub Actions only `--list` works:
 * without it the script prints the selection and exits 97 before building or
 * launching anything (`refusesToRunSpecs`). Linux, Windows and CI still run.
 *
 * USAGE
 *   bun run check:e2e-touched            select and RUN (CI, or a non-Mac machine)
 *   bun run check:e2e-touched --list     only print what it would run
 *   bun run check:e2e-touched --base=main   diff against another base
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, basename, dirname, extname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { quarantinedSpecs } from "./e2e-quarantine.ts";

/** More than this many specs and it is not a gate any more, it is the suite. */
const MAX_SPECS = 8;

/**
 * "I could not measure" is not "red". The board's check runner reads this
 * exit code as NOT MEASURED (`NOT_MEASURED_EXIT` in server/services/
 * review-checks.ts) and gives an `unknown` verdict instead of bouncing the
 * card: on 2026-09-06 a transient Vite failure in an agent's worktree came
 * back as `2`, which the runner counts as a plain failure, and a green
 * delivery was refused for a reason that had nothing to do with its code.
 */
const NOT_MEASURED_EXIT = 97;

const E2E_DIR = "tests/e2e";

/** Files whose change says nothing about which surface moved. */
const IGNORED = /^(docs|openspec|landing|desktop-tauri|performance|bench)\//;

/** A Mac outside GitHub Actions only lists: running the specs needs a browser. */
export function refusesToRunSpecs(o: { platform: string; githubActions: boolean; listOnly: boolean }): boolean {
  return o.platform === "darwin" && !o.githubActions && !o.listOnly;
}

function sh(cmd: string[], cwd?: string): string {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", cwd });
  if (p.exitCode !== 0) return "";
  return new TextDecoder().decode(p.stdout);
}

/**
 * The files this branch changed: committed since the base, plus the worktree.
 * `null` when the branch has no merge base with `base`: the committed half of
 * the diff cannot be read, and counting only `git status` would call a branch
 * of 32 changed files "1 changed file". That is what the PR CI did until
 * 15/09/2026: its checkout is one commit deep, `git merge-base` exited 1, and
 * the step printed "Nothing to run here" and exited 0 on every pull request.
 */
export function changedFiles(base: string, cwd: string = process.cwd()): { committed: number; files: string[] } | null {
  const mergeBase = sh(["git", "merge-base", "HEAD", base], cwd).trim();
  if (!mergeBase) return null;
  const out = new Set<string>();
  let committed = 0;
  for (const line of sh(["git", "diff", "--name-only", `${mergeBase}..HEAD`], cwd).split("\n")) {
    if (line.trim()) { out.add(line.trim()); committed += 1; }
  }
  for (const line of sh(["git", "status", "--porcelain"], cwd).split("\n")) {
    const path = line.slice(3).trim();
    if (path) out.add(path.includes(" -> ") ? path.split(" -> ")[1]! : path);
  }
  return { committed, files: [...out].filter((f) => !IGNORED.test(f) && existsSync(join(cwd, f))) };
}

/** The spec files this branch adds against `base` (committed and in the worktree). */
function addedSpecs(base: string): Set<string> {
  const mergeBase = sh(["git", "merge-base", "HEAD", base]).trim();
  const out = new Set<string>();
  const lines = [
    ...(mergeBase ? sh(["git", "diff", "--name-only", "--diff-filter=A", `${mergeBase}..HEAD`]).split("\n") : []),
    ...sh(["git", "status", "--porcelain"]).split("\n").filter((l) => l.startsWith("A") || l.startsWith("??")).map((l) => l.slice(3)),
  ];
  for (const l of lines) if (l.trim().endsWith(".spec.ts")) out.add(l.trim());
  return out;
}

/**
 * The testids a source file puts in the DOM, template literals included: for
 * `pane-add-menu-${type}` the usable part is the static prefix, because that is
 * what a spec can match on (`[data-testid^="pane-add-menu-"]`).
 *
 * Only the three places that DECLARE a testid are read (`data-testid=`,
 * `testId:`, `getByTestId(`). Reading any string that happens to sit before a
 * `${` selected 75 specs out of 5 changed files on the first run, on tokens
 * like "famil" from a sentence: a gate that runs the whole suite is the suite.
 */
export function testIdsOf(source: string): string[] {
  const ids = new Set<string>();
  const patterns = [
    /data-testid\s*=\s*[{]?\s*["'`]([a-z0-9][a-z0-9-]*)/g,
    /\btestId:\s*["'`]([a-z0-9][a-z0-9-]*)/g,
    /\bgetByTestId\(\s*["'`]([a-z0-9][a-z0-9-]*)/g,
  ];
  for (const re of patterns) {
    for (const m of source.matchAll(re)) {
      const id = m[1]!.trim().replace(/-+$/, "");
      // A testid worth grepping has a shape: two words at least, and long
      // enough that the match is about this surface and not about a syllable.
      if (id.length >= 8 && id.includes("-")) ids.add(id);
    }
  }
  return [...ids];
}

/** Every spec of the suite, with its text read once. */
function specs(): { file: string; text: string }[] {
  if (!existsSync(E2E_DIR)) return [];
  return readdirSync(E2E_DIR)
    .filter((f) => f.endsWith(".spec.ts"))
    .map((f) => ({ file: join(E2E_DIR, f), text: readFileSync(join(E2E_DIR, f), "utf8") }));
}

/**
 * The names of the surface a file belongs to: its folder and its own module
 * name, lowercased. `client/src/components/Sidebar/TopicItem.tsx` gives
 * "sidebar" and "topicitem".
 */
export function areaTokens(file: string): string[] {
  const parts = file.split("/");
  const dir = parts[parts.length - 2] ?? "";
  const mod = basename(file, extname(file));
  return [dir.toLowerCase(), mod.toLowerCase()].filter((t) => t.length >= 5);
}

/**
 * How MANY specs a testid appears in. A testid used by dozens of them is
 * furniture on the way somewhere else (`pane-add-menu` is how 78 specs open a
 * pane), not the subject of any of them: linking a change to all 78 is the same
 * as running the suite, which is the thing this gate exists not to do.
 */
const FURNITURE_AT = 8;

/**
 * Signal strength, lowest first: this is the order the budget is spent in.
 *
 * THE AREA COMES BEFORE THE TESTID, and that order is the whole point. A spec
 * that shares the changed file's area is ABOUT that surface; a spec that merely
 * names one of its testids usually passes through it on the way somewhere else.
 * With the two swapped, a change to the three sidebar row files put eight specs
 * of other features in front of `sidebar-chevron-column.spec.ts`, which is the
 * one that went red in the nightly of 27/08.
 */
const RANK = { failed: -1, spec: 0, imported: 1, area: 2, testid: 3 } as const;

export interface SpecPick {
  file: string;
  why: string;
  rank: number;
}

/** The specs related to a set of changed files, strongest link first. */
export function selectSpecs(
  changed: string[],
  all: { file: string; text: string }[],
  read: (file: string) => string = (f) => readFileSync(f, "utf8"),
  failed: string[] = [],
): SpecPick[] {
  const picks = new Map<string, SpecPick>();
  const keep = (file: string, why: string, rank: number) => {
    const had = picks.get(file);
    if (!had || rank < had.rank) picks.set(file, { file, why, rank });
  };
  // Specs red in the PR's last merge group come first, whatever the diff says.
  for (const f of failed) {
    const spec = all.find((s) => s.file === f || basename(s.file) === basename(f));
    if (spec) keep(spec.file, "red in the last merge group of this PR", RANK.failed);
  }

  for (const file of changed) {
    if (file.startsWith(E2E_DIR) && file.endsWith(".spec.ts")) {
      keep(file, "the spec itself changed", RANK.spec);
      continue;
    }
    // Only the code that DRAWS a surface. A unit test, a script or a config
    // changing says nothing about which spec to run, and their strings are
    // quoted examples, not testids in the DOM.
    if (!/^(client\/src|server|shared|relay|cli)\//.test(file)) continue;
    if (!/\.(ts|tsx)$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    let source = "";
    try {
      source = read(file);
    } catch {
      continue;
    }

    const moduleName = basename(file, extname(file));
    // The tail an import of THIS file must end with: its
    // folder plus its name. The name alone cannot tell two
    // files apart, and the repo has several pairs of them:
    // `server/types.ts` and `shared/types.ts` both end in
    // `types`, so a changed `server/types.ts` used to drag
    // in every spec importing `shared/types`, and its reds
    // landed on cards that never touched it.
    const importTail = `${basename(dirname(file))}/${moduleName}`;
    const tokens = areaTokens(file);
    const ids = testIdsOf(source);
    const users = new Map<string, string[]>();
    for (const id of ids) {
      users.set(id, all.filter((s) => s.text.includes(id)).map((s) => s.file));
    }

    for (const spec of all) {
      // An import of the changed module, folder included:
      // `from "../../shared/terminal-session-types"` for
      // shared/terminal-session-types.ts.
      const tailRe = new RegExp(
        `from\\s+["'][^"']*${importTail}["']`,
      );
      if (moduleName.length >= 5 && tailRe.test(spec.text)) {
        keep(spec.file, `${file} is imported by the spec`, RANK.imported);
        continue;
      }
      // AND THE SPEC THAT NAMES THE SURFACE. A spec can measure a surface
      // without naming a single testid of it: `sidebar-chevron-column.spec.ts`
      // asks the DOM for `role="tree"` and reads boxes, so no testid links it
      // to the sidebar files it is about. The folder is the link that is left,
      // and it is derived, not written down: `client/src/components/Sidebar/*`
      // to `sidebar-*.spec.ts`.
      const specName = basename(spec.file, ".spec.ts");
      const token = tokens.find((t) => specName === t || specName.startsWith(`${t}-`));
      if (token) {
        keep(spec.file, `${file} is in the "${token}" area`, RANK.area);
        continue;
      }
      const own = ids.find((id) => {
        const list = users.get(id) ?? [];
        return list.includes(spec.file) && list.length <= FURNITURE_AT;
      });
      if (own) keep(spec.file, `${file} draws "${own}"`, RANK.testid);
    }
  }

  return [...picks.values()].sort((a, b) => a.rank - b.rank || a.file.localeCompare(b.file));
}

/** Spec paths of the FAILED tests in a job log: only the lines marked red, passed specs are not named. */
export function specsInLog(log: string): string[] {
  const red = log.split("\n").filter((l) => /✘|\u2718|^\S*\s+\d+\) \[/.test(l));
  return [...new Set(red.join("\n").match(/tests\/e2e\/[\w./-]+\.spec\.ts/g) ?? [])];
}

/**
 * Specs that failed in the latest merge-group run of this branch's PR.
 * Best effort: without `gh`, a PR or a merge-group run it is empty.
 */
function failedInLastMergeGroup(): string[] {
  // CI has a detached checkout: the workflow hands the PR number over, `gh pr view` is the local fallback.
  // In a merge group the number comes from the queue branch name (`.../pr-<n>-<sha>`).
  const given = process.env.E2E_PR_NUMBER ?? "";
  const pr = (/pr-(\d+)-/.exec(given)?.[1] ?? (given || sh(["gh", "pr", "view", "--json", "number", "-q", ".number"]))).trim();
  if (!/^\d+$/.test(pr)) return [];
  const runs = sh([
    "gh", "run", "list", "--workflow", "ci.yml", "--event", "merge_group", "--limit", "200",
    "--json", "databaseId,headBranch,conclusion", "-q",
    `[.[] | select(.headBranch | contains("/pr-${pr}-")) | select(.conclusion == "failure") | select((.databaseId | tostring) != "${process.env.GITHUB_RUN_ID ?? ""}")][0].databaseId`,
  ]).trim();
  if (!/^\d+$/.test(runs)) return [];
  return specsInLog(sh(["gh", "run", "view", runs, "--log-failed"]));
}

/**
 * The directory this run must BUILD its bundle into, or `null` when the
 * global-setup's own contract applies.
 *
 * `null` in two cases: an explicit `TOPICS_E2E_BUNDLE_DIR` (someone built it
 * elsewhere, as the CI does), and the main checkout, which is where `git-dir`
 * and `git-common-dir` are the same directory and the client watcher keeps
 * `public/` fresh. A linked worktree has its own `git-dir` under
 * `<main>/.git/worktrees/<name>`: there the bundle is built into a directory
 * named after that worktree, stable across runs so the copy is reused.
 */
export function ownBundleDir(
  env: { TOPICS_E2E_BUNDLE_DIR?: string; [key: string]: string | undefined },
  gitDir: string,
  gitCommonDir: string,
  tmp: string,
): string | null {
  if (env.TOPICS_E2E_BUNDLE_DIR?.trim()) return null;
  if (resolve(gitDir) === resolve(gitCommonDir)) return null;
  return join(tmp, "topics-e2e-touched", basename(resolve(gitDir)));
}

/** The lowest Node the client's Vite agrees to start on (`^20.19 || >=22.12`). */
const MIN_NODE = { major: 20, minor: 19 };

/** Node builds this gate may fall back to when the one on PATH is too old. */
const NODE_FALLBACKS = ["/opt/homebrew/bin/node", "/opt/homebrew/opt/node/bin/node", "/usr/local/bin/node"];

/** `v20.19.0` and friends to a pair; anything unreadable counts as too old. */
export function parseNodeVersion(out: string): { major: number; minor: number } | null {
  const m = /^v(\d+)\.(\d+)\./.exec(out.trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/** Whether that version can run the client build at all. */
export function nodeIsRecentEnough(v: { major: number; minor: number } | null): boolean {
  if (!v) return false;
  if (v.major !== MIN_NODE.major) return v.major > MIN_NODE.major;
  return v.minor >= MIN_NODE.minor;
}

/**
 * THE INTERPRETER IS CHOSEN, NOT INHERITED. `vite` and `playwright` start
 * through `#!/usr/bin/env node`, so they run on whatever Node comes first in
 * PATH. The board's check runner spawns `sh -lc`, and the login profile puts
 * the system Node (18.14 on 2026-09-06) in front of the homebrew one: Vite
 * refused it (`crypto.hash is not a function`), the gate said NOT MEASURED,
 * and two green deliveries bounced for a red that belonged to the machine.
 * So the gate probes, and only when the inherited Node is too old names a
 * newer one explicitly. Returns null when PATH is already fine.
 */
export function pickNodeBin(
  versionOf: (bin: string) => string | null = (bin) => sh([bin, "--version"]) || null,
  candidates: readonly string[] = NODE_FALLBACKS,
): string | null {
  if (nodeIsRecentEnough(parseNodeVersion(versionOf("node") ?? ""))) return null;
  for (const bin of candidates) {
    if (nodeIsRecentEnough(parseNodeVersion(versionOf(bin) ?? ""))) return bin;
  }
  return null;
}

/**
 * The environment the build and the runner get: `NODE_OPTIONS` dropped. The
 * same login profile exports a `--disable-warning=` that an older Node
 * rejects outright ("is not allowed in NODE_OPTIONS"), and nothing this gate
 * runs needs any of it.
 */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.NODE_OPTIONS;
  return out;
}

/** Builds the client into `dir`. The build's own output is the only message. */
function buildBundle(dir: string, nodeBin: string | null, env: NodeJS.ProcessEnv): boolean {
  console.log(`check:e2e-touched: linked worktree, building the bundle into ${dir}\n`);
  if (nodeBin) console.log(`check:e2e-touched: the Node on PATH is too old for Vite, building with ${nodeBin}\n`);
  const vite = ["./node_modules/.bin/vite", "build", "--outDir", dir, "--emptyOutDir", "--logLevel", "error"];
  const proc = Bun.spawnSync(nodeBin ? [nodeBin, ...vite] : vite, { cwd: "client", stdout: "inherit", stderr: "inherit", env });
  return proc.exitCode === 0;
}

function main(): number {
  const args = process.argv.slice(2);
  const listOnly = args.includes("--list");
  const base = (args.find((a) => a.startsWith("--base="))?.split("=")[1] ?? "main").trim();

  const gitDir = sh(["git", "rev-parse", "--git-dir"]).trim();
  if (!gitDir) {
    console.error("check:e2e-touched: not a git checkout, nothing to compare. NOT MEASURED.");
    return NOT_MEASURED_EXIT;
  }
  if (!sh(["git", "rev-parse", "--verify", base]).trim()) {
    console.error(`check:e2e-touched: base "${base}" does not exist here. NOT MEASURED.`);
    return 2;
  }

  const diff = changedFiles(base);
  if (!diff) {
    console.error(
      `check:e2e-touched: HEAD and "${base}" have no merge base here (a shallow checkout?), ` +
        "so the committed changes cannot be listed. NOT MEASURED.",
    );
    return 2;
  }
  // The committed count is the one to compare with the pull request's own file count.
  console.log(`check:e2e-touched: ${diff.committed} file(s) committed since the merge base with ${base}.`);
  const changed = diff.files;
  if (changed.length === 0) {
    console.log(`check:e2e-touched: nothing changed against ${base}, no spec to run.`);
    return 0;
  }

  // A spec in the quarantine (scripts/e2e-quarantine.json) is not run by the merge queue, this step included.
  const quarantined = quarantinedSpecs();
  const picked = selectSpecs(changed, specs(), undefined, failedInLastMergeGroup()).filter((p) => !quarantined.has(basename(p.file)));
  if (picked.length === 0) {
    console.log(
      `check:e2e-touched: ${changed.length} changed file(s), no spec names any of their testids, ` +
        "imports them or shares their area. Nothing to run here; the nightly stays the full measurement.",
    );
    return 0;
  }

  // OVER BUDGET IT RUNS THE STRONGEST LINKS, it does not give up. Skipping
  // altogether is how a wide change gets no gate at all, which is the state
  // this script was written to leave.
  // A spec ADDED by this branch runs first among the non-red ones: it is the one nobody has
  // measured yet, and the alphabetical tie-break cut it out of a wide change (card 2e4d42e3).
  // Red specs of the merge group stay ahead and run even past the cap.
  const added = addedSpecs(base);
  const isRed = (p: { rank: number }) => Number(p.rank === RANK.failed);
  picked.sort((a, b) => isRed(b) - isRed(a) || Number(added.has(b.file)) - Number(added.has(a.file)));
  const redCount = picked.filter((p) => p.rank === RANK.failed).length;
  const cut = Math.max(MAX_SPECS, redCount);
  const run = picked.slice(0, cut);
  const left = picked.slice(cut);
  console.log(`check:e2e-touched: ${picked.length} spec(s) related to ${changed.length} changed file(s).`);
  for (const p of run) console.log(`  ${p.file}  (${p.why})`);
  if (left.length) {
    console.log(
      `  ... and ${left.length} more, above the ${MAX_SPECS} this gate runs: ` +
        "a change that wide is measured by the nightly.",
    );
  }
  if (listOnly) return 0;
  if (refusesToRunSpecs({ platform: process.platform, githubActions: process.env.GITHUB_ACTIONS === "true", listOnly })) {
    console.error("check:e2e-touched: specs run in the PR CI (e2e (0)), never on this Mac: use --list. NOT MEASURED.");
    return NOT_MEASURED_EXIT;
  }

  const env = childEnv(process.env);
  const nodeBin = pickNodeBin();
  const bundleDir = ownBundleDir(env, gitDir, sh(["git", "rev-parse", "--git-common-dir"]).trim(), tmpdir());
  if (bundleDir) {
    if (!buildBundle(bundleDir, nodeBin, env)) {
      console.error("check:e2e-touched: the client bundle does not build, so the specs cannot run. NOT MEASURED.");
      return NOT_MEASURED_EXIT;
    }
    env.TOPICS_E2E_BUNDLE_DIR = bundleDir;
  }

  const files = run.map((p) => p.file);
  // Playwright through the same chosen Node, not `npx`: `npx` re-resolves
  // `node` from PATH and would land on the old one again.
  const playwright = ["./node_modules/.bin/playwright", "test", ...files, "--reporter=line"];
  console.log(`\n$ ${(nodeBin ? [nodeBin, ...playwright] : playwright).join(" ")}\n`);
  const proc = Bun.spawnSync(nodeBin ? [nodeBin, ...playwright] : playwright, {
    stdout: "inherit",
    stderr: "inherit",
    env,
  });
  return proc.exitCode === 0 ? 0 : 1;
}

// Only when RUN, never when imported: `selectSpecs` and `testIdsOf` have their
// own unit test, and an import that launches Playwright is a trap.
if (import.meta.main) process.exit(main());
