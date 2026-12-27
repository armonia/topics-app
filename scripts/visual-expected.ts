/**
 * Splits the screens a render rewrote into the ones declared on purpose
 * (tests/visual/expected/*.txt) and the ones that were not: a screen outside the
 * declarations is a regression to look at, not a baseline to rewrite.
 */
import { readFileSync } from "node:fs";

export interface Verdict {
  allowed: string[];
  outside: string[];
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
  return { allowed, outside };
}

if (import.meta.main) {
  const [changedFile, ...declarations] = process.argv.slice(2);
  const changed = readFileSync(changedFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  const expected = declarations.flatMap((f) => parseExpected(readFileSync(f, "utf8")));
  const v = classify(changed, expected);
  console.log(JSON.stringify(v));
  process.exit(v.outside.length === 0 ? 0 : 1);
}
