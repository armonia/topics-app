/**
 * Who can do what, for the native runtime.
 *
 * THE GAP IT CLOSES. The native runtime runs the tools ITSELF: there is no CLI
 * in between applying its own rules, so the rules are these and nothing else.
 * At first `bash` and `write_file` just executed, and on a real machine, with
 * dispatched agents running on their own, that is the gap that does damage.
 *
 * IT IS NOT A SANDBOX, and that is worth saying up front because the difference
 * matters: a shell command can always get out of any perimeter (`ssh`,
 * `curl | sh`, an interpreter). What is decided here is WHAT THE AGENT MAY ASK
 * FOR, not what the operating system lets it do. It stops mistakes and
 * unfortunate initiative, not an adversary.
 *
 * THE LEVELS ARE THE ONES TOPICS ALREADY HAS (`AutonomyLevel`, on the topic),
 * because a second permission system next to the first is the sure way to end
 * up with zero working ones:
 *
 *   - `ask`        - proposes and does not touch: reading yes, writing and
 *                    executing no. It is the CLIs' "plan mode", translated.
 *   - `auto-apply` - works in the project: reads, writes, executes. Outside the
 *                    perimeter it does not go (`tools.ts` already handles that),
 *                    and DESTRUCTIVE commands stay out.
 *   - `yolo`       - everything, and it is an explicit choice by whoever sets it.
 *
 * THE DEFAULT IS `auto-apply`, not `yolo`. The CLIs historically started in
 * `bypassPermissions` and Topics inherited that default so as not to silence
 * existing chats; but that default described somebody else's program, whereas
 * here execution is ours and so is the choice. An agent that never saw a line
 * of configuration must not be able to run `rm -rf`.
 */

import { killGuardReason } from "./kill-guard";
import { liveCheckoutRefusal } from "../../lib/live-checkout-branch-guard";
import { realpathSync } from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";
import { homedir, tmpdir } from "os";
import type { AutonomyLevel } from "../../../shared/types";

export type ToolDecision =
  | { allow: true }
  | { allow: false; reason: string };

/**
 * What THIS turn may remove or overwrite beyond the generic `/tmp` exception
 * below: its own scratch folder, and whatever it already created.
 *
 * Both fields are paths the CALLER resolved (`agent-loop.ts`, which knows the
 * tool's cwd). `decide` resolves symlinks on them and on every `rm` target as
 * far as the path exists (`realish`); the part that does not exist yet is
 * compared as written, so a target not created yet is still judged.
 */
export type TurnScope = {
  tempDir?: string;
  createdPaths?: ReadonlySet<string>;
  /** The `bash` call's own cwd, to resolve a relative `rm` target against. */
  cwd?: string;
  /**
   * The checkout the production server runs from. A `bash` that would move its
   * HEAD is refused at every level: on 09/12 native turns ran `git checkout
   * topics/<card>` there and the server restarted on unmerged code.
   */
  productionRoot?: string;
};


/** `/tmp/topics-turn-<id>`, one per call to `runAgentTurn`. */
export function turnTempDir(turnId: string): string {
  return resolve(tmpdir(), `topics-turn-${turnId}`);
}

/** True when the absolute path `abs` sits inside (or is) `dir`. */
function insideDir(abs: string, dir: string): boolean {
  const rel = relative(resolve(dir), abs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Il livello di chi non ha scelto. Vedi l'intestazione: non è `yolo`. */
export const DEFAULT_AUTONOMY: AutonomyLevel = "auto-apply";

/**
 * I tool che non modificano niente: leggere è sempre concesso.
 *
 * `todo_write` AND `web_fetch` BELONG HERE, and it is not a convenient
 * exception. `ask` is the plan mode: propose without touching. Writing the plan
 * IS what that mode asks for, and the list touches nothing: it exists in the
 * transcript, not on disk. Refusing it would mean the agent asked to plan
 * cannot use the planning tool.
 *
 * `web_fetch` performs a GET over http(s) and returns its text. It sends no
 * body, writes nothing, and the schemes that would leave the perimeter
 * (`file:`, `data:`) are refused in `tools.ts` BEFORE the network. Reading a
 * documentation page is exactly what proposing a plan takes, instead of
 * guessing one.
 */
const READ_ONLY = new Set(["read_file", "grep", "glob", "todo_write", "web_fetch", "tool_search"]);

// A TOOL MOUNTED FROM AN MCP SERVER IS NEVER READ-ONLY, and that is why
// READ_ONLY is an allowlist of names WE wrote rather than a heuristic. An
// inherited tool arrives as `mcp__<server>__<tool>` (see `mcp-fleet.ts`): it
// does whatever a server outside this repo decided, a name that reads like a
// search may well post something, and so it goes through the gate below like
// everything else. `ask` refuses it, `auto-apply` runs it, and the topic's
// autonomy level stays the only thing that decides.

/**
 * Comandi che non si eseguono nemmeno in `auto-apply`.
 *
 * NON è un antivirus e non prova a esserlo: chi vuole aggirarlo ci mette un
 * secondo (`r''m`, una variabile, uno script). È una rete contro l'errore, e
 * l'errore ha una forma riconoscibile — un `rm -rf` con un percorso sbagliato,
 * un `git reset --hard` su lavoro non committato, un `push --force` sul ramo di
 * qualcun altro. Sono le cose che NON SI ANNULLANO, ed è l'unico criterio con
 * cui questa lista cresce.
 *
 * In `yolo` passano: chi sceglie quel livello sta dicendo esattamente questo.
 */
const DESTRUCTIVE = [
  { re: /\bgit\s+reset\s+--hard\b/, what: "git reset --hard" },
  { re: /\bgit\s+clean\s+-[a-zA-Z]*f/, what: "git clean -f" },
  { re: /\bgit\s+push\b.*(--force\b|-f\b)/, what: "git push forzato" },
  { re: /\bgit\s+branch\s+-D\b/, what: "cancellazione forzata di un ramo" },
  { re: /\b(mkfs|dd)\s/, what: "scrittura diretta su disco" },
  { re: /\bchmod\s+-R\s+777\b/, what: "chmod -R 777" },
  { re: />\s*\/dev\/(sd|disk)/, what: "scrittura su un device" },
  // Il caso che ha fatto storia altrove: cancellare la home o la radice.
];

// ---------------------------------------------------------------------------
// `rm`, read the way the shell reads it (card 6c9f53f7).
//
// WHY A PARSER AND NOT A REGEX. The regex this replaces let through, on main,
// `rm --recursive ~/Projects`, `rm -v -rf ~/Projects`, and `rm -rf ~` from a
// cwd under /tmp (it read `~` as a relative name). Every variant was a new
// spelling of the same thing, so the cure is to stop guessing spellings: the
// command is split into words with the shell's own quoting rules, every
// substitution (`$( )`, backticks, `<( )`, `${ }`, an unquoted heredoc) is read
// as the script it is, and each `rm` target is resolved to the path the kernel
// would act on, symlinks included, from the folder `cd` actually left it in.
//
// THE RULE FOR WHAT CANNOT BE KNOWN: a word whose value depends on anything but
// its own text (`$`, a `~` that is not the leading home, backticks, `$( )`,
// `${ }`, a glob, braces) is not a literal, and an `rm` that has one among its
// arguments is refused. Guessing what it expands to is the widening this guard
// exists to avoid.
// ---------------------------------------------------------------------------

/** Roots whose contents are scratch by definition. Matched on the RESOLVED path, never the root itself. */
const TEMP_ROOT = /^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)\/./;

/** A shell word after quote removal. `value` is null when an expansion keeps it from being a literal. */
type Word = { raw: string; value: string | null; subs: Script[] };
type Op = ";" | "&&" | "||" | "|" | "&" | "(" | ")";
type Token = { kind: "word"; word: Word; redir: boolean } | { kind: "op"; op: Op };
type Script = Token[];
type WordBuilder = { v: string; lit: boolean; subs: Script[] };

const OPERATOR_CHARS = new Set([";", "&", "|", "(", ")", "<", ">"]);
const REDIRECT_OP = /^(?:&>>?|<<<|<<-?|<>|<&|>>|>\||>&|<|>)/;

function wordEnds(c: string | undefined): boolean {
  return c === undefined || c === " " || c === "\t" || c === "\n" || OPERATOR_CHARS.has(c);
}

/**
 * Splits a command into words and operators with the POSIX/bash quoting rules.
 * `home` is what a leading `~` stands for, or null when it cannot be trusted
 * (the script reassigns HOME), in which case `~` is not a literal.
 */
class ShellReader {
  private i = 0;
  private heredocs: { delim: string; quoted: boolean; strip: boolean; into: Word }[] = [];

  constructor(private readonly s: string, private readonly home: string | null) {}

  /** The whole input, or (with `stopAtParen`) up to the `)` that closes a `$(`. */
  script(stopAtParen: boolean): Script {
    const s = this.s;
    const out: Script = [];
    let depth = 0;
    while (this.i < s.length) {
      const c = s[this.i]!;
      const next = s[this.i + 1];
      if (c === " " || c === "\t") { this.i++; continue; }
      if (c === "\\" && next === "\n") { this.i += 2; continue; }
      if (c === "#") { while (this.i < s.length && s[this.i] !== "\n") this.i++; continue; }
      if (c === "\n") { this.i++; out.push({ kind: "op", op: ";" }); this.readHeredocs(); continue; }
      if (c === ")") {
        this.i++;
        if (depth === 0 && stopAtParen) return out;
        depth = Math.max(0, depth - 1);
        out.push({ kind: "op", op: ")" });
        continue;
      }
      if (c === "(") { this.i++; depth++; out.push({ kind: "op", op: "(" }); continue; }
      if (c === ";") {
        this.i++;
        if (s[this.i] === ";") this.i++;
        if (s[this.i] === "&") this.i++;
        out.push({ kind: "op", op: ";" });
        continue;
      }
      if (c === "|") {
        this.i += next === "|" || next === "&" ? 2 : 1;
        out.push({ kind: "op", op: next === "|" ? "||" : "|" });
        continue;
      }
      if (c === "&" && next !== ">") {
        this.i += next === "&" ? 2 : 1;
        out.push({ kind: "op", op: next === "&" ? "&&" : "&" });
        continue;
      }
      if ((c === "<" || c === ">") && next === "(") {
        // Process substitution: the inner script runs, the word is a /dev/fd path nobody can know.
        this.i += 2;
        out.push({ kind: "word", word: { raw: `${c}(`, value: null, subs: [this.script(true)] }, redir: false });
        continue;
      }
      const io = /^\d*/.exec(s.slice(this.i))![0];
      const opMatch = REDIRECT_OP.exec(s.slice(this.i + io.length));
      if (opMatch) {
        this.i += io.length + opMatch[0].length;
        out.push({ kind: "word", word: this.redirectTarget(opMatch[0]), redir: true });
        continue;
      }
      out.push({ kind: "word", word: this.word(), redir: false });
    }
    return out;
  }

  private redirectTarget(op: string): Word {
    while (this.s[this.i] === " " || this.s[this.i] === "\t") this.i++;
    const target = wordEnds(this.s[this.i]) ? { raw: "", value: "", subs: [] } : this.word();
    if (op.startsWith("<<") && op !== "<<<") {
      this.heredocs.push({ delim: target.value ?? target.raw, quoted: /['"\\]/.test(target.raw), strip: op === "<<-", into: target });
    }
    return target;
  }

  /** Heredoc bodies start after the newline that ends their command; an unquoted one still expands. */
  private readHeredocs(): void {
    const s = this.s;
    for (const h of this.heredocs.splice(0)) {
      let body = "";
      while (this.i < s.length) {
        const nl = s.indexOf("\n", this.i);
        const end = nl < 0 ? s.length : nl;
        const line = s.slice(this.i, end);
        this.i = end + 1;
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        body += `${line}\n`;
      }
      if (h.quoted) continue;
      const b: WordBuilder = { v: "", lit: true, subs: [] };
      new ShellReader(body, this.home).quoted(b, null);
      h.into.subs.push(...b.subs);
    }
  }

  private word(): Word {
    const s = this.s;
    const start = this.i;
    const b: WordBuilder = { v: "", lit: true, subs: [] };
    let braces = false;
    while (!wordEnds(s[this.i])) {
      const c = s[this.i]!;
      if (c === "\\") {
        const n = s[this.i + 1];
        if (n !== "\n") b.v += n ?? "\\";
        this.i += n === undefined ? 1 : 2;
        continue;
      }
      if (c === "'") {
        const end = s.indexOf("'", this.i + 1);
        if (end < 0) { b.lit = false; this.i = s.length; break; }
        b.v += s.slice(this.i + 1, end);
        this.i = end + 1;
        continue;
      }
      if (c === '"') { this.i++; this.quoted(b, '"'); continue; }
      if (c === "$") { this.dollar(b, false); continue; }
      if (c === "`") { this.backtick(b); continue; }
      if (c === "~" && this.i === start) { this.tilde(b); continue; }
      // A `~` anywhere else, a glob, braces: what they expand to is not in the text.
      if (c === "~" || c === "*" || c === "?") b.lit = false;
      // `[` is a glob only with its `]` in the same word: `[ -f x ]` is the test command.
      if (c === "[" && /^[^\s;&|()<>]*\]/.test(s.slice(this.i + 1))) b.lit = false;
      if (c === "{" || c === "}") braces = true;
      b.v += c;
      this.i++;
    }
    const raw = s.slice(start, this.i);
    if (braces && raw !== "{" && raw !== "}") b.lit = false;
    return { raw, value: b.lit ? b.v : null, subs: b.subs };
  }

  /** Inside `"..."` (terminator `"`) or an unquoted heredoc body (terminator null). */
  quoted(b: WordBuilder, terminator: string | null): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (c === terminator) { this.i++; return; }
      if (c === "\\" && "$`\"\\\n".includes(s[this.i + 1] ?? "x")) {
        if (s[this.i + 1] !== "\n") b.v += s[this.i + 1];
        this.i += 2;
      } else if (c === "$") this.dollar(b, true);
      else if (c === "`") this.backtick(b);
      else { b.v += c; this.i++; }
    }
    if (terminator) b.lit = false;
  }

  private dollar(b: WordBuilder, inQuotes: boolean): void {
    const s = this.s;
    const n = s[this.i + 1] ?? "";
    if (n === "(") {
      // `$(cmd)`, and `$((expr))` read the same way: its inner parens balance.
      this.i += 2;
      b.lit = false;
      b.subs.push(this.script(true));
      return;
    }
    if (n === "{") {
      const end = closingBrace(s, this.i + 2);
      b.lit = false;
      b.subs.push(new ShellReader(s.slice(this.i + 2, end), this.home).script(false));
      this.i = end + 1;
      return;
    }
    if (n === "'" && !inQuotes) {
      let j = this.i + 2;
      while (j < s.length && s[j] !== "'") j += s[j] === "\\" ? 2 : 1;
      b.lit = false;
      this.i = j + 1;
      return;
    }
    const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(s.slice(this.i + 1));
    if (name || (n === '"' && !inQuotes)) {
      b.lit = false;
      this.i += 1 + (name ? name[0].length : 0);
      return;
    }
    b.v += "$";
    this.i++;
  }

  private backtick(b: WordBuilder): void {
    const s = this.s;
    let j = this.i + 1;
    let inner = "";
    while (j < s.length && s[j] !== "`") {
      if (s[j] === "\\" && "$`\\".includes(s[j + 1] ?? "x")) { inner += s[j + 1]; j += 2; }
      else inner += s[j++];
    }
    b.lit = false;
    b.subs.push(new ShellReader(inner, this.home).script(false));
    this.i = j + 1;
  }

  /** A leading `~` or `~/...` is the home folder; `~user`, `~+`, `~"x"` are not resolved. */
  private tilde(b: WordBuilder): void {
    const after = this.s[this.i + 1];
    this.i++;
    if (this.home !== null && (after === "/" || wordEnds(after))) b.v += this.home;
    else { b.v += "~"; b.lit = false; }
  }
}

/** Index of the `}` closing a `${` whose body starts at `from` (quotes respected), or the end. */
function closingBrace(s: string, from: number): number {
  let depth = 1;
  for (let j = from; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") j++;
    else if (c === "'" || c === '"') { const end = s.indexOf(c, j + 1); j = end < 0 ? s.length : end; }
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return j;
  }
  return s.length;
}

/**
 * `p` with every symlink resolved, as far as the path exists; the part that
 * does not exist yet is kept as written. With `follow` false the LAST
 * component is kept as it is: `rm link` removes the link, not what it points at.
 */
function realish(p: string, follow: boolean): string {
  const abs = resolve(p);
  if (follow || abs === "/") return realPrefix(abs);
  return join(realPrefix(dirname(abs)), basename(abs));
}

function realPrefix(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(realPrefix(parent), basename(p));
  }
}

/** The folders a command may run in; null when not known. */
type Cwds = ReadonlySet<string> | null;
type RmContext = { scope?: TurnScope; home: string; tildeHome: string | null };

const RM_ROOT_REASON = "rm sulla radice o sulla home";
const RM_FORCED_REASON = "rm ricorsivo o forzato";
const RM_UNRESOLVED_REASON = "rm con un argomento che non si risolve in un percorso letterale";

/** Words that open or close a construct; the command proper starts after them. */
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "time"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const RM_WORD = /\brm\b/;
/** What an `rm` recursive or forced option looks like, for a command whose name is not a literal. */
const RM_DANGER_FLAG = /^-(?:-(?:r|f|n)|[a-zA-Z]*[rRf])/;
/** rm's long options that neither recurse nor force (GNU accepts any unambiguous prefix). */
const RM_SAFE_LONG = ["dir", "interactive", "one-file-system", "preserve-root", "verbose", "help", "version"];
/** A literal word that is itself a script handed to something else (`bash -c`, `eval`, `ssh`). */
const SHELL_TEXT = /[\s;&|<>()`$]/;

function readScript(text: string, ctx: RmContext): Script {
  return new ShellReader(text, ctx.tildeHome).script(false);
}

/** True when deleting `real` would delete the root or the home folder (or a folder holding it). */
function protectedTarget(real: string, ctx: RmContext): boolean {
  return real === "/" || insideDir(ctx.home, real);
}

/** True when `real` is something this turn owns: under a temp root, its own temp folder, or a path it created. */
function ownedTarget(real: string, scope?: TurnScope): boolean {
  if (TEMP_ROOT.test(real)) return true;
  if (scope?.tempDir && insideDir(real, realish(scope.tempDir, true))) return true;
  for (const created of scope?.createdPaths ?? []) if (realish(created, false) === real) return true;
  return false;
}

/** The real paths `target` names from each possible cwd, or null when that cannot be known. */
function resolveTarget(target: string, cwds: Cwds): string[] | null {
  // `..` after a symlink climbs from where the link points, not from where it sits.
  if (target.split("/").includes("..")) return null;
  // A trailing slash makes rm follow a symlink and empty the folder it points at.
  const follow = target.endsWith("/");
  if (isAbsolute(target)) return [realish(target, follow)];
  if (cwds === null) return null;
  return [...cwds].map((cwd) => realish(join(cwd, target), follow));
}

/**
 * The verdict on one `rm` invocation. Options are read in every form GNU and
 * BSD rm accept (short, clustered, separate, long, long prefixes, after the
 * operands); a recursive or forced rm passes only when every target is owned.
 */
function rmVerdict(args: readonly Word[], cwds: Cwds, ctx: RmContext): string | null {
  let recursive = false;
  let forced = false;
  let afterDashes = false;
  const targets: string[] = [];
  for (const arg of args) {
    const v = arg.value;
    if (v === null) return RM_UNRESOLVED_REASON;
    if (afterDashes || v === "-" || !v.startsWith("-")) targets.push(v);
    else if (v === "--") afterDashes = true;
    else if (v.startsWith("--")) {
      const name = v.slice(2).split("=")[0]!;
      if ("recursive".startsWith(name) || "no-preserve-root".startsWith(name)) recursive = true;
      // `--force`, or an option this list does not know: assume the worst.
      else if (!RM_SAFE_LONG.some((o) => o.startsWith(name))) forced = true;
    } else {
      if (/[rR]/.test(v)) recursive = true;
      if (v.includes("f")) forced = true;
    }
  }
  const dangerous = recursive || forced;
  // No visible target with -r/-f: they come from somewhere else (`xargs rm -rf`).
  if (dangerous && targets.length === 0) return RM_FORCED_REASON;
  for (const target of targets) {
    const reals = resolveTarget(target, cwds);
    if (reals === null) {
      if (dangerous) return RM_FORCED_REASON;
      continue;
    }
    if (reals.some((r) => protectedTarget(r, ctx))) return RM_ROOT_REASON;
    if (dangerous && !reals.every((r) => ownedTarget(r, ctx.scope))) return RM_FORCED_REASON;
  }
  return null;
}

/** One simple command: its substitutions, then any `rm` it runs, directly or through another program. */
function judgeCommand(words: readonly Word[], redirs: readonly Word[], cwds: Cwds, ctx: RmContext): string | null {
  for (const w of [...words, ...redirs]) {
    for (const sub of w.subs) {
      const why = judgeScript(sub, cwds, ctx);
      if (why) return why;
    }
  }
  const start = commandStart(words);
  const name = words[start];
  if (name && name.value === null && words.slice(start + 1).some((w) => w.value !== null && RM_DANGER_FLAG.test(w.value))) {
    return RM_UNRESOLVED_REASON;
  }
  // `rm` anywhere in the words, so `sudo rm`, `env X=1 rm`, `xargs rm`, `ssh host rm` are all seen.
  let remote = false;
  for (let k = start; k < words.length; k++) {
    const w = words[k]!;
    if (w.value === null) {
      if (RM_WORD.test(w.raw)) return RM_UNRESOLVED_REASON;
      continue;
    }
    const base = w.value.slice(w.value.lastIndexOf("/") + 1);
    // On another machine only absolute targets mean anything.
    if (base === "rm") return rmVerdict(words.slice(k + 1), remote ? null : cwds, ctx);
    if (base === "ssh") remote = true;
    if (SHELL_TEXT.test(w.value) && RM_WORD.test(w.value)) {
      const why = judgeScript(readScript(w.value, ctx), null, ctx);
      if (why) return why;
    }
  }
  return null;
}

function commandStart(words: readonly Word[]): number {
  let k = 0;
  while (k < words.length && (KEYWORDS.has(words[k]!.value ?? "") || ASSIGNMENT.test(words[k]!.raw))) k++;
  return k;
}

/**
 * Where a `cd`/`pushd`/`popd` lands from each folder in `cwds`; null when not
 * known. Only a literal absolute or plain relative operand is followed.
 */
function cdLanding(args: readonly Word[], builtin: string, cwds: Cwds, ctx: RmContext): Cwds {
  if (builtin === "popd") return null;
  let k = 0;
  while (k < args.length && /^-[LPe@]+$/.test(args[k]!.value ?? "")) k++;
  if (args[k]?.value === "--") k++;
  const op = args[k];
  if (op === undefined) return builtin === "cd" && ctx.tildeHome !== null ? new Set([realish(ctx.tildeHome, true)]) : null;
  const v = op.value;
  if (v === null || v === "-" || /^[+-]\d/.test(v) || v.split("/").includes("..")) return null;
  if (isAbsolute(v)) return new Set([realish(v, true)]);
  // CDPATH would send a relative `cd` somewhere else.
  if (cwds === null || process.env.CDPATH) return null;
  return new Set([...cwds].map((cwd) => realish(join(cwd, v), true)));
}

function union(a: Cwds, b: Cwds): Cwds {
  return a === null || b === null ? null : new Set([...a, ...b]);
}

/**
 * Walks a script command by command, keeping the folders each one may run in.
 * `succ` holds where the cwd is when every command so far in an `&&` chain
 * succeeded; `any` holds every folder it may be in otherwise (a `cd` that
 * failed, a `||` branch, the next line after `;`). A `cd` in a pipeline or in
 * the background runs in a subshell and moves nothing; a `( )` subshell gives
 * back the folders it started from.
 */
function judgeScript(script: Script, start: Cwds, ctx: RmContext): string | null {
  let any = start;
  let succ = start;
  let andChain = true;
  const saved: { any: Cwds; succ: Cwds; andChain: boolean }[] = [];
  let words: Word[] = [];
  let redirs: Word[] = [];
  let before: Op = ";";
  for (let k = 0; k <= script.length; k++) {
    const t = script[k];
    if (t?.kind === "word") {
      (t.redir ? redirs : words).push(t.word);
      continue;
    }
    const after: Op = t?.op ?? ";";
    if (words.length > 0 || redirs.length > 0) {
      const here = andChain ? succ : any;
      const why = judgeCommand(words, redirs, here, ctx);
      if (why) return why;
      const name = words[commandStart(words)]?.value;
      if ((name === "cd" || name === "pushd" || name === "popd") && before !== "|" && after !== "|" && after !== "&") {
        const args = words.slice(commandStart(words) + 1);
        succ = cdLanding(args, name, here, ctx);
        any = union(any, cdLanding(args, name, any, ctx));
      }
      words = [];
      redirs = [];
    }
    if (t === undefined) break;
    if (after === ";" || after === "&") {
      andChain = true;
      succ = any;
    } else if (after === "||") andChain = false;
    else if (after === "(") saved.push({ any, succ, andChain });
    else if (after === ")") ({ any, succ, andChain } = saved.pop() ?? { any, succ, andChain });
    before = after;
  }
  return null;
}

/** A script that sets HOME may point `~` anywhere, so `~` stops being a literal there. */
const HOME_ASSIGNMENT = /(?:^|[\s;&|(])HOME\+?=/;

/**
 * How the guard reads `command`, flattened for tests: `w:value` for a literal
 * word, `x:raw` for one that is not, an `r` prefix for a redirection target,
 * `op:;` for an operator, and each substitution's own tokens inside `[ ]`.
 */
export function shellTokens(command: string, home: string | null = "/h"): string[] {
  const flat = (script: Script): string[] =>
    script.flatMap((t) => {
      if (t.kind === "op") return [`op:${t.op}`];
      const w = t.word;
      const head = `${t.redir ? "r" : ""}${w.value === null ? `x:${w.raw}` : `w:${w.value}`}`;
      return [head, ...w.subs.flatMap((sub) => ["[", ...flat(sub), "]"])];
    });
  return flat(new ShellReader(command, home).script(false));
}

/** The reason an auto-apply `bash` command's `rm` is refused, or null when every `rm` in it is safe. */
function rmReason(command: string, scope?: TurnScope): string | null {
  const home = homedir();
  const ctx: RmContext = { scope, home: realish(home, true), tildeHome: HOME_ASSIGNMENT.test(command) ? null : home };
  const start: Cwds = scope?.cwd ? new Set([realish(scope.cwd, true)]) : null;
  return judgeScript(readScript(command, ctx), start, ctx);
}

const MKDIR_CALL = /\bmkdir\b([^;&|\n]*)/g;
const WORKTREE_ADD_CALL = /\bgit\s+worktree\s+add\s+([^;&|\n]*)/g;

/**
 * Best-effort paths a successful `bash` call just created, absolute and
 * resolved against `cwd`: `mkdir` (any flags, any number of targets) and
 * `git worktree add` (the path argument, skipping its own flags).
 *
 * This is NOT a shell parser — quoting, substitution and `&&` chains inside a
 * single segment can still fool it — so it only WIDENS what `targetAllowed`
 * accepts, never narrows: missing a path here just means that path stays
 * closed to a later `rm`, the safe direction to be wrong in.
 */
export function pathsCreatedBy(command: string, cwd: string): string[] {
  const found: string[] = [];
  for (const m of command.matchAll(MKDIR_CALL)) {
    for (const arg of m[1]!.trim().split(/\s+/)) {
      if (!arg || arg.startsWith("-")) continue;
      found.push(isAbsolute(arg) ? resolve(arg) : resolve(cwd, arg));
    }
  }
  for (const m of command.matchAll(WORKTREE_ADD_CALL)) {
    const args = m[1]!.trim().split(/\s+/);
    const path = args.find((a) => !a.startsWith("-"));
    if (path) found.push(isAbsolute(path) ? resolve(path) : resolve(cwd, path));
  }
  return found;
}

/**
 * Questo tool, con questi argomenti, si può eseguire?
 *
 * Restituisce un motivo LEGGIBILE quando dice no: quel testo torna all'agente
 * come risultato del tool, ed è ciò che gli permette di cambiare strada invece
 * di ritentare uguale. Un rifiuto muto fa girare l'agente in tondo.
 */
export function decide(
  tool: string,
  input: Record<string, unknown>,
  level: AutonomyLevel = DEFAULT_AUTONOMY,
  scope?: TurnScope,
): ToolDecision {
  if (READ_ONLY.has(tool)) return { allow: true };

  if (level === "ask") {
    return {
      allow: false,
      reason:
        `Questa conversazione è in modalità «chiedi prima»: puoi leggere e cercare, ` +
        `ma non modificare né eseguire. Descrivi cosa faresti e lascia decidere all'utente.`,
    };
  }

  // Not an autonomy matter: a mistyped option order kills processes that are not ours, at every level.
  if (tool === "bash") {
    const killReason = killGuardReason(String(input.command ?? ""));
    if (killReason) return { allow: false, reason: killReason };
    if (scope?.productionRoot && scope.cwd) {
      const liveReason = liveCheckoutRefusal(String(input.command ?? ""), scope.cwd, scope.productionRoot);
      if (liveReason) return { allow: false, reason: `${liveReason} (${scope.productionRoot} is the checkout the Topics server runs from.)` };
    }
  }

  if (level === "yolo") return { allow: true };

  // auto-apply: si lavora, ma le cose irreversibili no.
  if (tool === "bash") {
    const cmd = String(input.command ?? "");
    const what = rmReason(cmd, scope);
    if (what) {
      return {
        allow: false,
        reason:
          `Comando bloccato (${what}): è un'operazione che non si annulla, e questa ` +
          `conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente. ` +
          `rm su /tmp e sulle cartelle temporanee, con un percorso scritto per intero, è invece permesso.`,
      };
    }
    for (const d of DESTRUCTIVE) {
      if (d.re.test(cmd)) {
        return {
          allow: false,
          reason:
            `Comando bloccato (${d.what}): è un'operazione che non si annulla, e questa ` +
            `conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente.`,
        };
      }
    }
  }

  return { allow: true };
}

/** Il livello di una topic, normalizzato. Un valore sconosciuto cade sul default. */
export function levelFor(raw: string | null | undefined): AutonomyLevel {
  return raw === "ask" || raw === "auto-apply" || raw === "yolo" ? raw : DEFAULT_AUTONOMY;
}

/**
 * The turn now owns what a SUCCESSFUL tool call just made, so a later `rm` on
 * that path is cleanup of its own work (RT-07). Called by the loop after each
 * non-error result; a failed write or `mkdir` created nothing to own.
 */
export function recordTurnCreatedPaths(
  created: Set<string>,
  tool: string,
  input: Record<string, unknown>,
  workspace: string,
): void {
  if (tool === "write_file" || tool === "edit_file") {
    const raw = String(input.path ?? "");
    if (raw) created.add(isAbsolute(raw) ? resolve(raw) : resolve(workspace, raw));
  } else if (tool === "bash") {
    const cwd = input.cwd ? String(input.cwd) : workspace;
    const abs = isAbsolute(cwd) ? resolve(cwd) : resolve(workspace, cwd);
    for (const p of pathsCreatedBy(String(input.command ?? ""), abs)) created.add(p);
  }
}
