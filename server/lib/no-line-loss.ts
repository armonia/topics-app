/** Line helpers for migrations that rewrite a live file: what counts as a content line, and when two lines are the same. */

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
