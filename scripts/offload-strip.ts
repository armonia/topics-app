/**
 * Keep only the text a shell EXECUTES: heredoc bodies, quoted strings and comments are dropped,
 * while `bash -c "..."`, `eval "..."`, heredocs fed to a shell and `$( )` / backtick
 * substitutions stay visible. Used by offload guards so `echo "run pytest later"` is not
 * mistaken for a heavy suite. Not a shell parser: a state tokenizer. Run as a filter:
 * `echo "cmd" | bun scripts/offload-strip.ts`.
 */
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const MAX_DEPTH = 6;
const SEP = /[;&|(){}\n`]/;

function base(word: string): string {
  return word.split("/").pop() ?? word;
}

function lastSegmentWords(tail: string): string[] {
  const parts = tail.split(SEP);
  return (parts[parts.length - 1] ?? "").split(/\s+/).filter(Boolean);
}

function execContext(tail: string): boolean {
  const words = lastSegmentWords(tail);
  const last = words[words.length - 1];
  if (last === undefined) return false;
  if (last === "eval") return true;
  return /^-[A-Za-z]*c$/.test(last) && words.slice(0, -1).some((w) => SHELLS.has(base(w)));
}

function shellFed(tail: string): boolean {
  return lastSegmentWords(tail).some((w) => SHELLS.has(base(w)));
}

function substitutions(text: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("$((", i)) {
      i += 3;
      continue;
    }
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

interface Pending {
  terminator: string;
  dash: boolean;
  keep: boolean;
  quoted: boolean;
}

export function stripExecuted(s: string, depth = 0): string {
  if (depth > MAX_DEPTH) return "";
  const out: string[] = [];
  let pending: Pending[] = [];
  let i = 0;
  const n = s.length;
  const tail = () => out.join("").slice(-400);
  while (i < n) {
    const c = s[i] as string;
    if (c === "\\") {
      out.push(s.slice(i + 1, i + 2) !== "\n" ? s.slice(i, i + 2) : " ");
      i += 2;
    } else if (c === "'") {
      let j = s.indexOf("'", i + 1);
      if (j < 0) j = n;
      const body = s.slice(i + 1, j);
      out.push(execContext(tail()) ? ` ${stripExecuted(body, depth + 1)} ` : '""');
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      let raw = "";
      while (j < n && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < n) {
          raw += s.slice(j, j + 2);
          j += 2;
        } else {
          raw += s[j];
          j++;
        }
      }
      if (execContext(tail())) {
        out.push(` ${stripExecuted(raw.replace(/\\(["\\$`])/g, "$1"), depth + 1)} `);
      } else {
        out.push('""');
        for (const sub of substitutions(raw)) out.push(` ; ${stripExecuted(sub, depth + 1)} ; `);
      }
      i = j + 1;
    } else if (c === "#" && (i === 0 || " \t\n;&|(".includes(s[i - 1] as string))) {
      const j = s.indexOf("\n", i);
      i = j < 0 ? n : j;
    } else if (s.startsWith("<<", i) && !s.startsWith("<<<", i)) {
      let j = i + 2;
      const dash = j < n && s[j] === "-";
      if (dash) j++;
      while (j < n && " \t".includes(s[j] as string)) j++;
      let quoted = j < n && "'\"".includes(s[j] as string);
      let terminator: string;
      if (quoted) {
        const q = s[j] as string;
        let k = s.indexOf(q, j + 1);
        if (k < 0) k = n;
        terminator = s.slice(j + 1, k);
        j = k + 1;
      } else {
        const word = /^[^\s;&|()<>]+/.exec(s.slice(j))?.[0] ?? "";
        quoted = /[\\'"]/.test(word);
        terminator = word.replace(/[\\'"]/g, "");
        j += word.length;
      }
      pending.push({ terminator, dash, keep: shellFed(tail()), quoted });
      out.push(" ");
      i = j;
    } else if (c === "\n" && pending.length) {
      out.push("\n");
      i++;
      for (const p of pending) {
        const body: string[] = [];
        while (i < n) {
          let k = s.indexOf("\n", i);
          if (k < 0) k = n;
          const line = s.slice(i, k);
          i = Math.min(k + 1, n);
          if ((p.dash ? line.replace(/^\t+/, "") : line) === p.terminator) break;
          body.push(line);
        }
        const text = body.join("\n");
        if (p.keep) out.push(`${stripExecuted(text, depth + 1)}\n`);
        else if (!p.quoted) for (const sub of substitutions(text)) out.push(`${stripExecuted(sub, depth + 1)}\n`);
      }
      pending = [];
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join("");
}

if (import.meta.main) {
  process.stdout.write(stripExecuted(await Bun.stdin.text()));
}
