/**
 * Which Rust program the production supervisor runs, and the way back when it
 * fails: the program of the PREVIOUS version, or, with none on this machine, the
 * same one again a limited number of times.
 *
 * A program is known by its key (server-program.ts). Files under TOPICS_HOME:
 *   server-engine-healthy    "<key>\t<folder>" of those that passed a boot check, newest first
 *   server-engine-rejected   "<key> <reason>" of those given up on
 *   server-engine-attempts   "<ms> <key>" of each failure with nothing to go back to
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Failures of the same program within the window before the supervisor waits. */
export const ATTEMPTS = 5;
export const ATTEMPTS_MS = 10 * 60_000;
const KEPT = 3;

export const healthyPath = (home: string) => join(home, "server-engine-healthy");
const rejectedPath = (home: string) => join(home, "server-engine-rejected");
const attemptsPath = (home: string) => join(home, "server-engine-attempts");

function lines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function save(home: string, path: string, list: string[]): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(path, list.map((line) => `${line}\n`).join(""));
}

const healthy = (home: string): [string, string][] => lines(healthyPath(home)).map((line) => line.split("\t") as [string, string]);
export const healthyKeys = (home: string): string[] => healthy(home).map(([key]) => key);
/** The folder of the code `key` was healthy on: a program starts on no newer migrations than its own. */
export const healthyRoot = (home: string, key: string): string | null => healthy(home).find(([k]) => k === key)?.[1] ?? null;
export const rejectedKeys = (home: string): string[] => lines(rejectedPath(home)).map((line) => line.split(" ")[0]!);

export function markHealthy(home: string, key: string, root: string): void {
  // The failures stay counted: a program that comes up well and then fails would
  // otherwise be started again for ever. They expire with their window.
  save(home, healthyPath(home), [`${key}\t${root}`, ...lines(healthyPath(home)).filter((l) => !l.startsWith(`${key}\t`))].slice(0, KEPT));
}

/** A person asks to try again what was given up on. */
export function forgetFailures(home: string): void {
  rmSync(rejectedPath(home), { force: true });
  rmSync(attemptsPath(home), { force: true });
}

export interface Candidates {
  /** The program of the code about to run. */
  tree: string | null;
  /** The program of the release before this one, known even before any boot check. */
  previousRelease: string | null;
  /** Is its program on this machine and does it say that key? */
  available(key: string): boolean;
}

function available(home: string, c: Candidates): string[] {
  const all = [c.tree, ...healthyKeys(home), c.previousRelease].filter((key): key is string => !!key);
  return [...new Set(all)].filter((key) => c.available(key));
}

/**
 * The key to run. The tree's, unless it was given up on or is not here. With all
 * of them given up on, the one that was last healthy. `null`: no program.
 */
export function choose(home: string, c: Candidates): string | null {
  const here = available(home, c);
  const rejected = rejectedKeys(home);
  return here.find((key) => !rejected.includes(key)) ?? healthyKeys(home).find((key) => here.includes(key)) ?? here[0] ?? null;
}

const recent = (home: string, key: string, now: number): string[] =>
  lines(attemptsPath(home)).filter((line) => line.endsWith(` ${key}`) && now - Number(line.split(" ")[0]) < ATTEMPTS_MS);

/** True while `key` failed too often lately to be started again now. */
export const onHold = (home: string, key: string, now: number): boolean => recent(home, key, now).length > ATTEMPTS;

/** Is there a program, other than `key` and not given up on, to go to? */
export function hasWayBack(home: string, key: string, c: Candidates): boolean {
  const rejected = rejectedKeys(home);
  return available(home, c).some((other) => other !== key && !rejected.includes(other));
}

export type Outcome =
  /** `key` is given up on: the next launch runs another program. */
  | "previous"
  /** Nothing to go to: the same program again. */
  | "again"
  /** Nothing to go to and too many failures: the supervisor waits. */
  | "hold";

/** What `key` failing for `reason` leads to, written down. */
export function fail(home: string, key: string, reason: string, c: Candidates, now: number): Outcome {
  if (hasWayBack(home, key, c)) {
    save(home, rejectedPath(home), [...lines(rejectedPath(home)).filter((l) => !l.startsWith(`${key} `)), `${key} ${reason.replaceAll("\n", " ")}`]);
    return "previous";
  }
  save(home, attemptsPath(home), [...lines(attemptsPath(home)).filter((line) => now - Number(line.split(" ")[0]) < ATTEMPTS_MS), `${now} ${key}`]);
  return onHold(home, key, now) ? "hold" : "again";
}
