/**
 * A SHELL COMMAND WITHOUT THE TEXT IT ONLY CARRIES.
 *
 * `git grep "cargo test"` or `git commit -m "fix bun test"` name a heavy command
 * and run none. This blanks the quoted arguments of the programs that read text
 * (grep, rg, git, echo, sed, …) and the body of a heredoc that only goes to a
 * file or a message, so the recogniser reads what actually runs.
 *
 * It keeps the text whenever it could run: piped into an interpreter, written to
 * a file the command then uses, inside `bash -c`, `ssh`, `bun -e`, `$(…)` or a
 * command it does not know. A command it cannot read is returned whole.
 *
 * Same rule as `native/turn-host/src/command_text.rs`, which the parity test of
 * `native/server-capacity` holds to this file.
 */

const READERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "git", "gh", "echo", "printf", "sed", "jq", "cat", "tee", "board-card", "pgrep", "pkill"]);
/** What a reader's output may be piped into and still not be run. */
const FILTERS = new Set(["head", "tail", "wc", "sort", "uniq", "cut", "tr", "less", "column", "nl"]);
const SKIPPED = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "sudo", "env", "time", "nice", "nohup", "command", "timeout", "xargs"]);
const CLOSERS = new Set(["}", "done", "fi"]);
/** `git` words that hand one of their arguments to a shell. */
const GIT_RUNS = /^(-x.*|--exec(=.*)?|run|foreach|filter-branch|alias\..*)$/;
const MAX_DEPTH = 32;

type Span = [number, number];
interface Word { value: string; quoted: Span[] }
interface Heredoc { tag: string; tabs: boolean; literal: boolean; body: Span | null }
interface Cmd { words: Word[]; writes: string[]; heredocs: Heredoc[]; pipe: number; parent: number }

class Unreadable extends Error {}

class Scanner {
  readonly cmds: Cmd[] = [];
  private at = 0;
  private pipes = 0;
  private pending: Heredoc[] = [];
  constructor(private readonly s: string[]) {}

  run(): void {
    this.script("", -1, 0);
    if (this.pending.length) throw new Unreadable();
  }

  private open(parent: number): number {
    this.cmds.push({ words: [], writes: [], heredocs: [], pipe: ++this.pipes, parent });
    return this.cmds.length - 1;
  }

  /** Reads commands up to `close` (`)`, a backtick, or "" for the end). */
  private script(close: string, parent: number, depth: number): void {
    if (depth > MAX_DEPTH) throw new Unreadable();
    let cmd = this.open(parent);
    let parens = 0;
    let closedGroup = false;
    const next = () => { if (this.cmds[cmd]!.words.length || this.cmds[cmd]!.heredocs.length) cmd = this.open(parent); };
    while (this.at < this.s.length) {
      const c = this.s[this.at]!;
      const d = this.s[this.at + 1];
      if (c === close && !(c === ")" && parens > 0)) { this.at++; return; }
      if (c === " " || c === "\t" || c === "\r") { this.at++; continue; }
      if (c === "#") { while (this.at < this.s.length && this.s[this.at] !== "\n") this.at++; continue; }
      if (c === "\n") { this.at++; this.bodies(); next(); closedGroup = false; continue; }
      if (c === "|") {
        const first = this.cmds[cmd]!.words[0]?.value;
        if (d === "|") { this.at += 2; next(); closedGroup = false; continue; }
        // A group piped somewhere: which of its commands feed the pipe is not followed.
        if (closedGroup || (first !== undefined && CLOSERS.has(first))) throw new Unreadable();
        const pipe = this.cmds[cmd]!.pipe;
        this.at += d === "&" ? 2 : 1;
        next();
        this.cmds[cmd]!.pipe = pipe;
        continue;
      }
      if (c === ";" || (c === "&" && d !== ">")) { this.at++; next(); closedGroup = false; continue; }
      if (c === "(") { this.at++; parens++; next(); continue; }
      if (c === ")") { this.at++; parens--; next(); closedGroup = true; continue; }
      if ((c === "<" || c === ">" || c === "&") && !(d === "(" && c !== "&")) { this.redirect(cmd, depth); continue; }
      closedGroup = false;
      this.cmds[cmd]!.words.push(this.word(cmd, depth));
    }
    if (close) throw new Unreadable();
  }

  private redirect(cmd: number, depth: number): void {
    let op = "";
    while (this.at < this.s.length && "<>&|".includes(this.s[this.at]!) && !(op && this.s[this.at + 1] === "(")) op += this.s[this.at++];
    const tabs = op === "<<" && this.s[this.at] === "-";
    if (tabs) this.at++;
    while (this.s[this.at] === " " || this.s[this.at] === "\t") this.at++;
    const from = this.at;
    const word = this.word(cmd, depth);
    if (op === "<<") {
      const literal = /['"\\]/.test(this.s.slice(from, this.at).join(""));
      const doc: Heredoc = { tag: word.value, tabs, literal, body: null };
      this.cmds[cmd]!.heredocs.push(doc);
      this.pending.push(doc);
    } else if (op === "<<<" || op === "<") {
      this.cmds[cmd]!.words.push(word);
    } else if (op.includes(">") && !/^\d*-?$/.test(word.value)) {
      this.cmds[cmd]!.writes.push(word.value);
    }
  }

  private bodies(): void {
    for (const doc of this.pending.splice(0)) {
      const start = this.at;
      for (;;) {
        if (this.at >= this.s.length) throw new Unreadable();
        const line = this.at;
        while (this.at < this.s.length && this.s[this.at] !== "\n") this.at++;
        let text = this.s.slice(line, this.at).join("");
        if (doc.tabs) text = text.replace(/^\t+/, "");
        this.at++;
        if (text === doc.tag) { doc.body = [start, line]; break; }
      }
    }
  }

  /** One shell word: its value without quotes, and where its quoted text is. */
  private word(cmd: number, depth: number): Word {
    const word: Word = { value: "", quoted: [] };
    let quote = "";
    let from = 0;
    const cut = () => { if (quote && this.at > from) word.quoted.push([from, this.at]); };
    while (this.at < this.s.length) {
      const c = this.s[this.at]!;
      const d = this.s[this.at + 1];
      if (quote === "'" || quote === "$'") {
        if (c === "'") { cut(); quote = ""; this.at++; continue; }
        if (c === "\\" && quote === "$'") { word.value += d ?? ""; this.at += 2; continue; }
        word.value += c;
        this.at++;
        continue;
      }
      if (c === "\\") { if (d !== "\n") word.value += d ?? ""; this.at += 2; continue; }
      const sub = d === "(" && (c === "$" || (!quote && (c === "<" || c === ">")));
      if (sub || (c === "`")) {
        cut();
        this.at += sub ? 2 : 1;
        this.script(sub ? ")" : "`", cmd, depth + 1);
        from = this.at;
        continue;
      }
      if (quote) {
        if (c === '"') { cut(); quote = ""; this.at++; continue; }
        word.value += c;
        this.at++;
        continue;
      }
      if (" \t\r\n;&|()<>".includes(c)) break;
      if (c === "'" || c === '"') { quote = c; this.at++; from = this.at; continue; }
      if (c === "$" && d === "'") { quote = "$'"; this.at += 2; from = this.at; continue; }
      word.value += c;
      this.at++;
    }
    if (quote) throw new Unreadable();
    return word;
  }
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Where the program's name is among the words: past assignments, keywords and wrappers. */
function programAt(words: Word[]): number {
  let wrapped = false;
  for (let i = 0; i < words.length; i++) {
    const value = words[i]!.value;
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(value)) continue;
    if (SKIPPED.has(value)) { wrapped = true; continue; }
    if (wrapped && /^(-.*|\d+(\.\d+)?[smhd]?)$/.test(value)) continue;
    return i;
  }
  return -1;
}

function blankSpans(chars: string[]): Span[] {
  const scanner = new Scanner(chars);
  scanner.run();
  const { cmds } = scanner;
  const at = cmds.map((c) => programAt(c.words));
  const name = cmds.map((c, i) => (at[i]! < 0 ? "" : fileName(c.words[at[i]!]!.value)));
  if (name.includes("case")) throw new Unreadable();
  const reads = cmds.map((c, i) => READERS.has(name[i]!) && !(name[i] === "git" && c.words.some((w) => GIT_RUNS.test(w.value))));

  /** The files a command writes and something that can run them then names. */
  const usedLater = (i: number): boolean => {
    const written = [...cmds[i]!.writes];
    if (name[i] === "tee") written.push(...cmds[i]!.words.slice(at[i]! + 1).map((w) => w.value).filter((v) => !v.startsWith("-")));
    const files = new Set(written.filter((f) => !f.startsWith("/dev/")).map(fileName).filter(Boolean));
    return files.size > 0 && cmds.some((c, j) => !reads[j] && c.words.some((w) => w.value.split(/[ \t\n;&|()=]+/).some((t) => files.has(fileName(t)))));
  };
  const inert: boolean[] = [];
  for (let i = 0; i < cmds.length; i++) {
    const { pipe, parent } = cmds[i]!;
    // A parent comes before its substitutions; one that runs nothing with them keeps them data.
    const held = parent < 0 || inert[parent]! || name[parent] === "" || name[parent] === "for";
    const piped = cmds.every((c, j) => j <= i || c.pipe !== pipe || reads[j] || FILTERS.has(name[j]!));
    inert.push(held && reads[i]! && piped && !usedLater(i));
  }

  const spans: Span[] = [];
  cmds.forEach((c, i) => {
    if (!inert[i]) return;
    for (const word of c.words.slice(at[i]! + 1)) spans.push(...word.quoted);
    for (const { body, literal } of c.heredocs) {
      if (body && (literal || !/\$\(|`/.test(chars.slice(...body).join("")))) spans.push(body);
    }
  });
  return spans;
}

export function withoutQuotedData(command: string): string {
  const chars = Array.from(command);
  let spans: Span[];
  try {
    spans = blankSpans(chars);
  } catch (error) {
    if (error instanceof Unreadable) return command;
    throw error;
  }
  const gone = new Set<number>();
  for (const [from, to] of spans) for (let i = from; i < to; i++) gone.add(i);
  return chars.filter((_, i) => !gone.has(i)).join("");
}
