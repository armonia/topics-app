/**
 * The side-by-side half of `check-route-latency.ts`: the base commit's checkout and the judgement
 * of HEAD against it.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/**
 * The cap for one route: the percentage OR the floor, whichever grants more.
 * Without the floor a half-millisecond route would fail on scheduler jitter;
 * without the percentage a 200 ms route could double without anyone noticing.
 *
 * THE FLOOR IS PER-ROUTE AND THE NOISE DICTATES IT, not a constant. With 1.5 ms
 * the same for everyone - the first version - the arithmetic ran like this:
 * `/api/topics` sits at 0.36 ms, so the cap came out at 1.86 and the route could
 * get 5.17 times worse and stay green; `dispatch_capacity` at 0.18 ms reached
 * 9.33 times. An absolute floor over sub-millisecond routes is NOT a wide
 * threshold: it is a threshold that cannot fire.
 *
 * The real noise is something this bench already measures, and it is the gap
 * between the two passes: `noise_ms` in the baseline carries it route by route.
 * The floor is twice that gap, with a minimum of 0.05 ms because a perfectly
 * stable route must not end up with a cap of zero. On `/api/topics` (measured
 * gap 0.01 ms) the cap drops from 1.86 to 0.58: from 5.17x to 1.6x.
 */
export function budgetMs(baseMs: number, tolerancePct: number, floorMs: number): number {
  return Math.max(baseMs * (1 + tolerancePct / 100), baseMs + Math.max(0.05, floorMs));
}

/** Rounds to 2 decimals: below a hundredth of a ms there is no signal. */
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type Medians<K extends string = string> = Record<K, number>;

/** One pass of the side-by-side bench: the same calls, on the base server and on the HEAD one. */
export interface PairedPass<K extends string = string> {
  base: Medians<K>;
  head: Medians<K>;
}

/** Margins of the side-by-side judgement. Base and HEAD share machine and minute, so no room is
 *  needed for hardware: only for two processes of the same code not reading alike. */
export const RELATIVE_TOLERANCE_PCT = 30;
export const RELATIVE_FLOOR_MS = 0.4;

/** A route is green once this many pairs find it in line, red once this many find it slow. */
export const PAIRS_TO_GREEN = 2;
export const PAIRS_TO_RED = 3;

export interface RelativeVerdict {
  /** Routes slower than the base, with the numbers that say so. */
  red: string[];
  /** Routes the pairs so far do not settle: another pair is needed. */
  open: string[];
}

/**
 * HEAD against the base, one vote per route per pair of servers. One disturbed pair must not
 * decide either way: a stall on HEAD's side would accuse, a stall on the base's side would
 * acquit. So a route needs two pairs in line to pass and three slow ones to fail, which four
 * pairs always settle. There is no "not comparable" outcome: the same commit gets green or red.
 */
export function relativeVerdict<K extends string>(keys: readonly K[], passes: PairedPass<K>[]): RelativeVerdict {
  if (passes.length === 0) throw new Error("no paired pass to judge");
  const out: RelativeVerdict = { red: [], open: [] };
  for (const key of keys) {
    const slow = passes.filter(
      (p) => !(p.head[key] <= budgetMs(p.base[key], RELATIVE_TOLERANCE_PCT, RELATIVE_FLOOR_MS)),
    ).length;
    if (slow >= PAIRS_TO_RED) {
      out.red.push(`${key}: ${passes.map((p) => `${round2(p.head[key])} ms (base ${round2(p.base[key])})`).join(", ")}`);
    } else if (passes.length - slow < PAIRS_TO_GREEN) {
      out.open.push(key);
    }
  }
  return out;
}

/**
 * The base commit checked out in a throwaway worktree, with its dependencies: HEAD's when the
 * lockfiles agree, its own install when they do not.
 */
export function checkoutBase(repoRoot: string, ref: string): string {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: "pipe" });
  const parent = mkdtempSync(`${tmpdir()}/topics-route-latency-base-`);
  const root = `${parent}/tree`;
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    try { git("worktree", "remove", "--force", root); } catch { /* never added */ }
    rmSync(parent, { recursive: true, force: true });
  };
  process.on("exit", remove);

  git("worktree", "add", "--detach", "--force", root, ref);
  for (const dir of [".", "client"]) {
    const read = (at: string) => readFileSync(resolve(at, dir, "bun.lock"), "utf8");
    if (read(root) === read(repoRoot)) {
      symlinkSync(resolve(repoRoot, dir, "node_modules"), resolve(root, dir, "node_modules"));
    } else {
      execFileSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd: resolve(root, dir), stdio: "inherit" });
    }
  }
  return root;
}
