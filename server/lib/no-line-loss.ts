/** Guard for migrations that rewrite a live file: no non-empty line may vanish unless a destination holds it or the caller allowed the drop. */

/** Normalizes a line: trims, drops list bullets, collapses whitespace. */
export function normalizeLine(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();
}

/** A level-1 markdown title is a label, not content: it never counts as a lost line. */
const isTitle = (line: string): boolean => /^#\s/.test(line.trim());

/** Non-empty normalized content lines of a text (titles excluded). */
export function contentLines(text: string): string[] {
  return text.split("\n").filter((l) => !isTitle(l)).map(normalizeLine).filter(Boolean);
}

/** Lines of `before` found in none of `afters` nor in `allowed` (order kept). */
export function findLostLines(before: string, afters: string[], allowed: string[] = []): string[] {
  const kept = new Set<string>();
  for (const a of afters) for (const l of a.split("\n")) kept.add(normalizeLine(l));
  for (const l of allowed) kept.add(normalizeLine(l));
  return contentLines(before).filter((l) => !kept.has(l));
}
