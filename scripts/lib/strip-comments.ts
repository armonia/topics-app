/**
 * Removes comments and keeps strings, so that a name written only to explain
 * something is not mistaken for a use of it (`script-wiring.ts`).
 */
import { regexLiteralEnd } from "./regex-literal";

/** `//` and block comments. In Rust a `'` opens a lifetime, not a string. */
export function stripSlashComments(src: string, quotes = `"'\``): string {
  let out = "";
  let i = 0;
  let last = ""; // last significant character, to tell a regex from a division
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (quotes.includes(c)) {
      let j = i + 1;
      while (j < src.length && src[j] !== c && (c === "`" || src[j] !== "\n")) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
      last = c;
    } else if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      out += " ";
    } else {
      const end = c === "/" && (last === "" || "(,=:[!&|?{};+-*~^<>%".includes(last)) ? regexLiteralEnd(src, i) : -1;
      if (end > 0) {
        out += src.slice(i, end);
        i = end;
        last = "/";
      } else {
        out += c;
        i++;
        if (c.trim()) last = c;
      }
    }
  }
  return out;
}

/**
 * `#` comments (YAML, shell, TOML, Python): a `#` at line start or after a
 * space, outside quotes. Cutting at the first `#` would delete the command that
 * follows `echo "step #1"`, and a deleted command is an invocation that vanishes.
 */
export function stripHashComments(src: string): string {
  return src
    .split(/\r?\n/)
    .map((line) => {
      let quote: string | null = null;
      for (let i = 0; i < line.length; i++) {
        const c = line[i]!;
        if (quote) {
          if (c === quote) quote = null;
        } else if (c === "'" || c === '"') {
          quote = c;
        } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

/** `source` of the file at `path`, without its comments. */
export function stripComments(path: string, source: string): string {
  if (/\.(tsx?|[cm]?jsx?|css|swift|kt|go|jsonc)$/.test(path)) return stripSlashComments(source);
  if (/\.rs$/.test(path)) return stripSlashComments(source, `"`);
  const markup = /\.(html|astro|vue|svelte|xml|plist|plist\.in)$/.test(path);
  if (markup) return stripSlashComments(source.replace(/<!--[\s\S]*?-->/g, " "), `"'\``);
  return stripHashComments(source);
}
