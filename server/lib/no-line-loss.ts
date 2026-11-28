/** Line helpers for migrations that rewrite a live file: what counts as a content line, and when two lines are the same. */

/** Normalizes a line: trims, drops list bullets, collapses whitespace. */
export function normalizeLine(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();
}

/** An opening or closing fence of a code block (``` or ~~~). */
const isFence = (line: string): boolean => /^\s*(?:```|~~~)/.test(line);

/**
 * Non-empty normalized content lines of a text. Only the document's title is left
 * out: the first non-empty line, when it is a level-1 heading (a label, not
 * content). A `# ` line anywhere else (a shell comment in a fenced code block, a
 * heading in the body) is content: it must be compared and protected like any other.
 */
export function contentLines(text: string): string[] {
  const out: string[] = [];
  let seenFirst = false;
  let inFence = false;
  for (const line of text.split("\n")) {
    const first = !seenFirst && line.trim() !== "";
    if (first) seenFirst = true;
    if (isFence(line)) inFence = !inFence;
    else if (first && !inFence && /^#\s/.test(line.trim())) continue;
    const normalized = normalizeLine(line);
    if (normalized) out.push(normalized);
  }
  return out;
}
