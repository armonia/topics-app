/**
 * Splits the screens a regeneration rewrote into the ones the PR declared on
 * purpose (tests/visual/expected-changes.txt) and the ones it did not.
 * A baseline may only move when the whole set of changed screens is declared:
 * anything outside the list is a regression to look at, not a baseline to rewrite.
 */
import { existsSync, readFileSync } from "node:fs";

export interface Verdict {
  allowed: string[];
  outside: string[];
  regenerate: boolean;
}

/** One png per line, path relative to __screenshots__ (e.g. `visual-phone/board.png`); `#` starts a comment. */
export function parseExpected(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/#.*/, "").trim())
    .filter(Boolean);
}

export function classify(changed: string[], expected: string[]): Verdict {
  const set = new Set(expected);
  const allowed = changed.filter((c) => set.has(c));
  const outside = changed.filter((c) => !set.has(c));
  return { allowed, outside, regenerate: allowed.length > 0 && outside.length === 0 };
}

if (import.meta.main) {
  const [changedFile, expectedFile] = process.argv.slice(2);
  const changed = readFileSync(changedFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  const expected = existsSync(expectedFile) ? parseExpected(readFileSync(expectedFile, "utf8")) : [];
  const v = classify(changed, expected);
  console.log(JSON.stringify(v));
  process.exit(v.regenerate ? 0 : 1);
}
