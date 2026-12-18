/**
 * D20, visual proof: `check-design-system` (spec-flow 0.8.0) wants one
 * `visual-proof.json` entry per touched `.tsx`, with an image at each of
 * 375/768/1440/3440 px and a non-empty `reference`. Nothing wrote that file
 * yet, which is why the PR step still runs the `--changed ""` placeholder (see
 * `.github/workflows/ci.yml`). This module is the writer: it runs at delivery,
 * off the SAME review preview the card's thumbnail already captures, so no
 * agent ever authors the proof by hand, and it commits what it writes itself
 * (an agent re-committing on a later 409 would otherwise attach the PREVIOUS
 * round's photos to the new HEAD).
 *
 * Format read from `node_modules/@armonia-io/spec-flow/dist/check-design-system.mjs`:
 * an array of `{ component, widths: { "375": file, ... }, reference }`, matched
 * by `component` === the touched file's repo-relative path, images resolved
 * relative to the `visual-proof.json` that holds them. There is no `--base`
 * flag: the base ref that script diffs against comes only from
 * `designSystem.base` in `spec-flow.completeness.json`, defaulting to
 * `origin/main`.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { runGit } from "../lib/run-git";
import { SPAWN_TIMEOUT } from "../lib/bounded-spawn";

export const PROOF_WIDTHS = [375, 768, 1440, 3440] as const;
/** The width whose shot also serves as the before/after reference. */
const REFERENCE_WIDTH = "1440";

interface DesignSystemConfig {
  uiRoots?: string[];
  uiExtensions?: string[];
  exclude?: string[];
  designFile?: string;
}

interface ProofEntry {
  component: string;
  widths: Record<string, string>;
  reference: string;
}

export interface VisualProofDeps {
  /** `git diff --name-only <baseRef>...HEAD` in `cwd`. Injected so tests never touch git. */
  diffNames(cwd: string, baseRef: string): string[];
  /** Same contract as `PreviewBrowser.screenshot`, plus an optional lossy format for the proof shots (3440px PNGs never leave the repo history). */
  screenshot(url: string, outPath: string, opts: { width: number; format?: "png" | "jpeg"; quality?: number }): Promise<boolean>;
  log?(msg: string, err?: unknown): void;
}

/** A capture failure the caller should surface to a human; everything else silently no-ops. */
export interface WriteVisualProofFailure {
  failure: string;
}

export type WriteVisualProofResult = { dir: string; written: string[] } | WriteVisualProofFailure | null;

function readConfig(cwd: string): DesignSystemConfig | null {
  try {
    const raw = JSON.parse(readFileSync(join(cwd, "spec-flow.completeness.json"), "utf8")) as { designSystem?: DesignSystemConfig };
    return raw.designSystem && typeof raw.designSystem === "object" ? raw.designSystem : null;
  } catch {
    return null;
  }
}

function touchedUiFiles(touched: string[], cfg: DesignSystemConfig): string[] {
  const exts = cfg.uiExtensions ?? [".tsx"];
  const roots = cfg.uiRoots ?? [];
  const exclude = (cfg.exclude ?? []).map((pattern) => new RegExp(pattern));
  return touched.filter((f) =>
    exts.some((ext) => f.endsWith(ext))
    && roots.some((root) => f === root || f.startsWith(`${root.replace(/\/$/, "")}/`))
    && !exclude.some((re) => re.test(f)));
}

/** A file our own `commitProofDir` writes: the proof manifest or one of its images. */
function isProofArtifact(rel: string): boolean {
  return /\/visual-proof\.json$/.test(rel) || /\/visual-proof\/[^/]+$/.test(rel) || /\.(jpe?g|png|webp)$/i.test(rel);
}

/**
 * Where the proof lives: inside the `openspec/changes/<name>/` the same PR
 * already touches, when there is one: that is the home D20 expects. When the
 * branch touches several changes, the one it actually authored (a proposal,
 * a task list, a design) wins over one that only holds proof artifacts, so a
 * proof once misplaced into another card's change does not keep pulling the
 * next rounds there. A card with no openspec proposal (most of them: see
 * CLAUDE.md on `openspec/` being for larger changes) still needs a proof, so
 * it falls back to a generic, consumer-wide folder named after its own
 * branch: never a person's path, never hand-picked.
 */
export function proofDirFor(touched: string[], branchSlug: string): string {
  const changeOf = (f: string): string | null => f.match(/^(openspec\/changes\/[^/]+)\//)?.[1] ?? null;
  const authored = touched.find((f) => changeOf(f) && !changeOf(f)!.endsWith("/_visual-proof-auto") && !isProofArtifact(f));
  const picked = authored ?? touched.find((f) => changeOf(f) && !changeOf(f)!.endsWith("/_visual-proof-auto"));
  return picked ? changeOf(picked)! : `openspec/changes/_visual-proof-auto/${branchSlug}`;
}

/**
 * The files the branch's OWN commits touched since `baseRef`: the
 * first-parent line from `tipRef`, merge commits skipped. A merge of main
 * into the branch brings in other cards' commits (and their
 * `openspec/changes/<other>/`) on the second parent; a three-dot diff
 * against a stale `origin/main` would count them as ours and the proof would
 * land in another card's change.
 */
export function gitDiffNames(cwd: string, baseRef: string, tipRef: string = "HEAD"): string[] {
  try {
    const out = execFileSync("git", ["log", "--first-parent", "--no-merges", "--name-only", "--format=", `${baseRef}..${tipRef}`], { cwd, encoding: "utf8", timeout: 5000 });
    return [...new Set(out.split("\n").filter(Boolean))];
  } catch {
    return [];
  }
}

/**
 * The last commit that touched the proof directory itself, i.e. our own
 * previous `commitProofDir` call (nothing else writes there). `null` on a
 * plain tmp dir with no git history (tests) or a dir never proven yet: the
 * cost-skip below is then never trusted and a fresh round always runs.
 */
function lastProofCommit(cwd: string, dirRel: string): string | null {
  try {
    const sha = execFileSync("git", ["log", "-1", "--format=%H", "--", dirRel], { cwd, encoding: "utf8", timeout: 5000 }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

/** True when none of `files` changed between `fromCommit` and `HEAD`. */
function unchangedSince(cwd: string, fromCommit: string, files: string[]): boolean {
  try {
    const diff = execFileSync("git", ["diff", "--name-only", fromCommit, "HEAD", "--", ...files], { cwd, encoding: "utf8", timeout: 5000 }).trim();
    return diff === "";
  } catch {
    return false;
  }
}

/**
 * Stages and commits only the proof directory, with its own message: a
 * re-delivery that lands with a `review_needs_commit` 409 must never pick up
 * these photos as if the agent had authored them, and a half-staged tree must
 * never block the worktree's dirt check (`worktreeRealDirt`). Best-effort:
 * nothing to commit (identical bytes) is not an error. `identity: true`
 * (`runGit`) falls back to a service git identity when the node has none of
 * its own, the same ripiego the land uses — without it, a node whose
 * environment never set `user.name`/`user.email` fails the commit silently
 * and leaves the proof as uncommitted dirt (`worktreeRealDirt`).
 */
async function commitProofDir(cwd: string, dirRel: string, fileCount: number, log?: VisualProofDeps["log"]): Promise<void> {
  const add = await runGit(cwd, ["add", "--", dirRel], { timeoutMs: SPAWN_TIMEOUT.write });
  if (add.code !== 0) {
    log?.(`[visual-proof] git add ${dirRel} failed`, add.stderr);
    return;
  }
  const commit = await runGit(
    cwd,
    ["commit", "-m", `chore: write D20 visual proof for ${fileCount} file(s)`, "--", dirRel],
    { timeoutMs: SPAWN_TIMEOUT.commit, identity: true },
  );
  if (commit.code !== 0) {
    log?.(`[visual-proof] commit of ${dirRel} failed (often just "nothing to commit")`, commit.stderr);
  }
}

/**
 * Cheap precheck, no screenshot involved: does `cwd`'s diff against `baseRef`
 * touch any `.tsx` under the consumer's declared UI roots? Lets a caller
 * decide whether chasing a live URL (a boot, a fetch) is worth it at all
 * BEFORE spending it — the question `writeVisualProof` answers for itself once
 * it already has a `url` or has given up looking for one.
 */
export function hasTouchedUiFiles(deps: Pick<VisualProofDeps, "diffNames">, args: { cwd: string; baseRef: string }): boolean {
  const cfg = readConfig(args.cwd);
  if (!cfg) return false;
  return touchedUiFiles(deps.diffNames(args.cwd, args.baseRef), cfg).length > 0;
}

/**
 * The D20 base ref is the task's OWN base branch, never a fixed `main`: a
 * card born off another branch diffs against that one, same as
 * `designSystem.base` in CI (`.github/workflows/ci.yml`).
 */
export function proofBaseRef(baseBranch: string | null | undefined): string {
  return `origin/${baseBranch || "main"}`;
}

/**
 * Captures the four widths off `args.url` (best-effort, abandons the round
 * rather than write a half proof) and writes/updates the entries for every
 * touched `.tsx` under the consumer's declared UI roots, then commits that one
 * directory on its own. Returns `null` when there is nothing to do (D20 isn't
 * configured, nothing UI was touched, or the touched files are unchanged since
 * the last proof commit); returns `{ failure }` when there is something to
 * prove but either no page was reachable to photograph (`args.url` is `null`,
 * `args.unavailableReason` says why) or a capture broke, for the caller to
 * tell a human.
 */
export async function writeVisualProof(
  deps: VisualProofDeps,
  args: { cwd: string; baseRef: string; url: string | null; branchName: string | null; unavailableReason?: string },
): Promise<WriteVisualProofResult> {
  const cfg = readConfig(args.cwd);
  if (!cfg) return null;

  const touched = deps.diffNames(args.cwd, args.baseRef);
  const uiFiles = touchedUiFiles(touched, cfg);
  if (!uiFiles.length) return null;

  if (!args.url) {
    return { failure: args.unavailableReason ?? "nessuna pagina utile da fotografare" };
  }

  const branchSlug = (args.branchName ?? "worktree").replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "") || "worktree";
  const dirRel = proofDirFor(touched, branchSlug);
  const dirAbs = join(args.cwd, dirRel);

  const proofPath = join(dirAbs, "visual-proof.json");
  let priorEntries: ProofEntry[] = [];
  if (existsSync(proofPath)) {
    try {
      const parsed = JSON.parse(readFileSync(proofPath, "utf8"));
      if (Array.isArray(parsed)) priorEntries = parsed;
    } catch (err) {
      deps.log?.(`[visual-proof] ${proofPath} unreadable, starting fresh`, err);
    }
  }
  const allProven = uiFiles.every((f) => priorEntries.some((e) => e.component === f));
  const lastCommit = allProven ? lastProofCommit(args.cwd, dirRel) : null;
  if (lastCommit && unchangedSince(args.cwd, lastCommit, uiFiles)) {
    return null; // these exact files are unchanged since the last proof commit: no new shots, no new commit
  }

  try {
    mkdirSync(dirAbs, { recursive: true });
  } catch (err) {
    deps.log?.(`[visual-proof] mkdir ${dirRel} failed`, err);
    return null;
  }

  // The before/after pair D20 asks for: carry the PREVIOUS round's reference-width
  // shot aside before this round overwrites it, so `reference` always points at a
  // real "before" picture rather than at the design file.
  const priorEntry = priorEntries.find((e) => uiFiles.includes(e.component));
  const priorReferenceImage = priorEntry?.widths?.[REFERENCE_WIDTH];
  const beforeName = `before-${REFERENCE_WIDTH}.jpg`;
  let reference: string | null = null;
  if (priorReferenceImage && existsSync(join(dirAbs, priorReferenceImage))) {
    try {
      copyFileSync(join(dirAbs, priorReferenceImage), join(dirAbs, beforeName));
      reference = beforeName;
    } catch (err) {
      deps.log?.(`[visual-proof] could not keep ${priorReferenceImage} as the before shot`, err);
    }
  }

  // One shared capture of the review preview for all four widths: it is the
  // same SPA page for every touched component, so there is nothing
  // per-component to photograph differently. JPEG, not PNG: a 3440px PNG
  // never leaves the repo's history once committed, a JPEG at this quality
  // still shows the layout.
  const widths: Record<string, string> = {};
  for (const width of PROOF_WIDTHS) {
    const name = `review-${width}.jpg`;
    // One browser, sequential by design (see preview-browser.ts).
    const ok = await deps.screenshot(args.url, join(dirAbs, name), { width, format: "jpeg", quality: 70 });
    if (!ok) {
      const reason = `screenshot at ${width}px failed`;
      deps.log?.(`[visual-proof] ${reason}: abandoning this round rather than write a half proof`);
      return { failure: reason };
    }
    widths[String(width)] = name;
  }
  // First round for this component: there is no "before" yet, so the reference
  // is the one picture that exists, the round's own 1440px shot.
  if (!reference) reference = widths[REFERENCE_WIDTH]!;

  const kept = priorEntries.filter((e) => !uiFiles.includes(e.component));
  const fresh: ProofEntry[] = uiFiles.map((component) => ({ component, widths, reference: reference! }));
  writeFileSync(proofPath, `${JSON.stringify([...kept, ...fresh], null, 2)}\n`);

  await commitProofDir(args.cwd, dirRel, uiFiles.length, deps.log);

  return { dir: dirRel, written: uiFiles };
}
