/**
 * The text a shell actually EXECUTES, out of a command line.
 *
 * Drops heredoc bodies (`<<EOF`, `<<'EOF'`, `<<-EOF`), the content of quoted
 * strings and comments, so `echo "run pytest later"` or a heredoc with a regex
 * mentioning a test runner never looks like a heavy command. Kept, because the
 * shell runs them: the string of `bash -c` / `eval` (also behind
 * `timeout 5 bash -c "..."`), the body of a heredoc fed to a shell, and every
 * `$( )` / backtick substitution, even inside double quotes.
 *
 * Not a shell parser: a state tokenizer. Callers fall back to the whole text
 * when it throws.
 */
import { basename } from "node:path";

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const MAX_DEPTH = 6;
const SEPARATOR = /[;&|(){}\n`]/;

/** Is the next string code the shell runs (`bash -lc `, `eval `)? */
function execContext(tail: string): boolean {
  const words = (tail.split(SEPARATOR).pop() ?? "").split(/\s+/).filter(Boolean);
  const last = words[words.length - 1];
  if (last === undefined) return false;
  if (last === "eval") return true;
  return /^-[A-Za-z]*c$/.test(last) && words.slice(0, -1).some((w) => SHELLS.has(basename(w)));
}

/** Is the current segment a shell (`cat x | bash <<EOF`): its heredoc body is code. */
function shellFed(tail: string): boolean {
  return (tail.split(SEPARATOR).pop() ?? "").split(/\s+/).some((w) => w !== "" && SHELLS.has(basename(w)));
}

/** Bodies of `$( )` (not `$(( ))`) and backticks inside a text. */
export function substitutions(text: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("$((", i)) { i += 3; continue; }
    if (text.startsWith("$(", i)) {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth) {
        if (text[j] === "(") depth++;
        else if (text[j] === ")") depth--;
        j++;
      }
      found.push(text.slice(i + 2, depth === 0 ? j - 1 : j));
      i = j;
      continue;
    }
    if (text[i] === "`") {
      const j = text.indexOf("`", i + 1);
      if (j < 0) break;
      found.push(text.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    if (text[i] === "\\") i++;
    i++;
  }
  return found;
}

interface PendingHeredoc { delimiter: string; dash: boolean; keep: boolean; quoted: boolean }

export function shellExecText(source: string, depth = 0): string {
  if (depth > MAX_DEPTH) return "";
  const out: string[] = [];
  let pending: PendingHeredoc[] = [];
  const n = source.length;
  let i = 0;
  const tail = (): string => out.join("").slice(-400);
  const indexFrom = (needle: string, from: number): number => {
    const k = source.indexOf(needle, from);
    return k < 0 ? n : k;
  };

  while (i < n) {
    const c = source[i]!;
    if (c === "\\") {
      out.push(source[i + 1] !== "\n" ? source.slice(i, i + 2) : " ");
      i += 2;
    } else if (c === "'") {
      const j = indexFrom("'", i + 1);
      const body = source.slice(i + 1, j);
      out.push(execContext(tail()) ? ` ${shellExecText(body, depth + 1)} ` : '""');
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      let raw = "";
      while (j < n && source[j] !== '"') {
        if (source[j] === "\\" && j + 1 < n) { raw += source.slice(j, j + 2); j += 2; } else { raw += source[j]; j++; }
      }
      if (execContext(tail())) {
        out.push(` ${shellExecText(raw.replace(/\\(["\\$`])/g, "$1"), depth + 1)} `);
      } else {
        out.push('""');
        for (const sub of substitutions(raw)) out.push(` ; ${shellExecText(sub, depth + 1)} ; `);
      }
      i = j + 1;
    } else if (c === "#" && (i === 0 || " \t\n;&|(".includes(source[i - 1]!))) {
      i = indexFrom("\n", i);
    } else if (source.startsWith("<<", i) && !source.startsWith("<<<", i)) {
      let j = i + 2;
      const dash = source[j] === "-";
      if (dash) j++;
      while (j < n && (source[j] === " " || source[j] === "\t")) j++;
      let quoted = source[j] === "'" || source[j] === '"';
      let delimiter: string;
      if (quoted) {
        const k = indexFrom(source[j]!, j + 1);
        delimiter = source.slice(j + 1, k);
        j = k + 1;
      } else {
        const word = /^[^\s;&|()<>]+/.exec(source.slice(j))?.[0] ?? "";
        quoted = /[\\'"]/.test(word);
        delimiter = word.replace(/[\\'"]/g, "");
        j += word.length;
      }
      pending.push({ delimiter, dash, keep: shellFed(tail()), quoted });
      out.push(" ");
      i = j;
    } else if (c === "\n" && pending.length) {
      out.push("\n");
      i++;
      for (const heredoc of pending) {
        const body: string[] = [];
        while (i < n) {
          const k = indexFrom("\n", i);
          const line = source.slice(i, k);
          i = Math.min(k + 1, n);
          if ((heredoc.dash ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) break;
          body.push(line);
        }
        const text = body.join("\n");
        if (heredoc.keep) out.push(`${shellExecText(text, depth + 1)}\n`);
        else if (!heredoc.quoted) for (const sub of substitutions(text)) out.push(`${shellExecText(sub, depth + 1)}\n`);
      }
      pending = [];
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join("");
}
