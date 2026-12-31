/**
 * One line of `security -i` is cut at a fixed buffer (4096 bytes in the tool's
 * own source); `-U` would then replace a secret with a cut copy. Stay well under.
 */
export const SECURITY_MAX_LINE = 3500;

/** Mirrors `security -i`'s own tokenizer: double-quoted words, backslash escapes inside them. */
export function quoteForSecurityStdin(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
