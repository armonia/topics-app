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
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";
import { existsSync, realpathSync } from "fs";
import { parse, type Command, type Node, type Script, type Word, type WordPart } from "unbash";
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
 * tool's cwd). `decide` reads the filesystem only to follow symlinks
 * (`realpath`) in an rm target: the part of a target that does not exist yet
 * is judged as written.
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
  // `git rm` is not rm (RT-12 reads rm only as a command name), but forced it drops uncommitted work.
  { re: /\bgit\s+rm\b[^;&|\n]*\s(-[a-zA-Z]*f[a-zA-Z]*|--force)\b/, what: "git rm forzato" },
  { re: />\s*\/dev\/(sd|disk)/, what: "scrittura su un device" },
  // Il caso che ha fatto storia altrove: cancellare la home o la radice.
];

const TEMP_ROOT = /^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)\/.+$/;

const REASON_ROOT = "rm sulla radice o sulla home";
const REASON_FORCED = "rm ricorsivo o forzato";
const REASON_UNRESOLVED = "rm con un bersaglio o un'opzione che non si risolve in un percorso letterale";
const REASON_UNPARSED = "comando che non si riesce ad analizzare";

/** Variables a target may start with, resolved from the environment the agent's shell inherits. */
const RESOLVED_VARIABLES = new Set(["HOME", "TMPDIR", "TMP"]);
/** Interpreters that run a string or their stdin as shell code. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/**
 * Commands that run the command named in their arguments. rm, a shell or eval is
 * looked for only behind these: `git rm` and `npm rm` are not rm (RT-12).
 */
const LAUNCHERS = new Set([
  "sudo", "doas", "env", "nohup", "nice", "ionice", "timeout", "gtimeout", "xargs", "find", "parallel",
  "command", "builtin", "exec", "stdbuf", "setsid", "caffeinate", "taskpolicy", "chrt", "flock", "unbuffer", "watch",
]);
/** Builtins that read shell code from a file operand. */
const SOURCE_COMMANDS = new Set(["source", "."]);
/** Commands that feed rm targets nobody wrote in the command line. */
const TARGET_FEEDERS = new Set(["xargs", "find", "parallel"]);
/** rm options that remove nothing more than plain `rm` does. */
const HARMLESS_LONG = ["interactive", "verbose", "dir", "one-file-system", "preserve-root", "help", "version"];
const HARMLESS_SHORT = /^-[idvI]+$/;

type ShellState = {
  /** Where a relative path lands; null once a `cd` went somewhere this guard cannot name. */
  cwd: string | null;
  /** True when the command assigns HOME, TMPDIR or TMP: their value is then unknown. */
  envTainted: boolean;
  source: string;
  /** The whole command as the agent wrote it, before any `bash -c` or `eval` unwrapping. */
  root: string;
  scope?: TurnScope;
};

function envValue(name: string, state: ShellState): string | null {
  if (state.envTainted || !RESOLVED_VARIABLES.has(name)) return null;
  const value = name === "HOME" ? process.env.HOME ?? homedir() : process.env[name];
  return value && isAbsolute(value) ? value : null;
}

/** Whether the command as a whole mentions rm: then code the guard cannot read is refused. */
function mentionsRm(state: ShellState): boolean {
  return /\brm\b/.test(state.root);
}

function plainParameter(part: WordPart): string | null {
  if (part.type === "SimpleExpansion") return part.text.slice(1);
  if (part.type !== "ParameterExpansion") return null;
  const p = part;
  if (p.operator || p.index !== undefined || p.indirect || p.length || p.slice || p.replace) return null;
  return p.parameter;
}

/**
 * The value the shell gives `word`, or null when it depends on an expansion
 * this guard does not resolve: `$(…)`, backticks, globs, braces, a `~` that is
 * not the leading one, any variable but a leading HOME / TMPDIR / TMP.
 */
function literalWord(word: Word, state: ShellState): string | null {
  const values = wordValues(word, state, false);
  return values ? values[0]! : null;
}

/** `{a,b}` with plain names only: its alternatives, or null for ranges, nesting or anything else. */
function braceAlternatives(text: string): string[] | null {
  const inner = text.slice(1, -1);
  return /^([\w+][\w.+-]*)?(,([\w+][\w.+-]*)?)+$/.test(inner) && !inner.includes("..") ? inner.split(",") : null;
}

/** `$$` is the shell's pid: digits only, so it can neither split nor climb a folder. */
const PID_PLACEHOLDER = "1";

/**
 * Every value the shell gives `word`, or null when one depends on an expansion
 * this guard does not resolve. With `braces`, a plain `{a,b}` yields one value
 * per alternative (`rm -rf /tmp/x-{a,b}` removes two literal paths).
 */
function wordValues(word: Word, state: ShellState, braces: boolean): string[] | null {
  const parts: WordPart[] = word.parts ?? [{ type: "Literal", value: word.value, text: word.text }];
  let outs = [""];
  for (const part of parts) {
    if (part.type === "BraceExpansion") {
      const alternatives = braces ? braceAlternatives(part.text) : null;
      if (alternatives === null) return null;
      outs = outs.flatMap((o) => alternatives.map((a) => o + a));
      continue;
    }
    const piece = literalPart(part, part === parts[0], state);
    if (piece === null) return null;
    outs = outs.map((o) => o + piece);
  }
  return outs;
}

/** The value of one part of a word; `leading` says it starts the word. */
function literalPart(part: WordPart, leading: boolean, state: ShellState): string | null {
  let out = "";
  if (part.type === "Literal") {
    if (/[*?[]/.test(part.value)) return null;
    if (!part.text.includes("~")) return part.value;
    const home = leading && /^~(\/|$)/.test(part.text) ? envValue("HOME", state) : null;
    return home === null ? null : home + part.value.slice(1);
  }
  if (part.type === "SingleQuoted" || part.type === "AnsiCQuoted") return part.value;
  if (part.type === "DoubleQuoted") {
    for (const child of part.parts) {
      if (child.type === "Literal") { out += child.value; continue; }
      const value = parameterValue(child, leading && out === "", state);
      if (value === null) return null;
      out += value;
    }
    return out;
  }
  const value = parameterValue(part, leading, state);
  // Unquoted, a value with blanks or glob characters would split or expand.
  return value === null || /[\s*?[]/.test(value) ? null : value;
}

/** A leading HOME / TMPDIR / TMP, or `$$` past the start; null for any other expansion. */
function parameterValue(part: WordPart, leading: boolean, state: ShellState): string | null {
  const name = plainParameter(part);
  if (name === "$" && !leading) return PID_PLACEHOLDER;
  return name !== null && leading ? envValue(name, state) : null;
}

/**
 * The real path `rm` acts on: symlinks in the parent folders followed, and the
 * last component followed too when the target ends in `/` or `/.` (that is how
 * `rm -r link/` empties the folder the link points to). The part that does not
 * exist yet is appended as written. Null when the filesystem refuses to answer.
 */
function realTarget(abs: string, followLast: boolean): string | null {
  let head = abs;
  const tail: string[] = [];
  if (!followLast && abs !== "/") { tail.push(basename(abs)); head = dirname(abs); }
  while (head !== "/" && !existsSync(head)) { tail.unshift(basename(head)); head = dirname(head); }
  try {
    return join(realpathSync(head), ...tail);
  } catch {
    return null;
  }
}

/** A trailing `/` or `/.` makes rm act on what the last component points to. */
function followsLast(target: string): boolean {
  return /\/\.?$/.test(target);
}

function absoluteTarget(target: string, cwd: string | null): string | null {
  if (isAbsolute(target)) return resolve(target);
  return cwd ? resolve(cwd, target) : null;
}

function owned(path: string, scope?: TurnScope, includeCreated = true): boolean {
  if (TEMP_ROOT.test(path)) return true;
  if (scope?.tempDir) {
    if (insideDir(path, scope.tempDir)) return true;
    // The real folder counts only while it is still a temp folder (macOS: /var -> /private/var).
    const realTemp = realTarget(resolve(scope.tempDir), true);
    if (realTemp && TEMP_ROOT.test(realTemp) && insideDir(path, realTemp)) return true;
  }
  if (!includeCreated) return false;
  for (const created of scope?.createdPaths ?? []) {
    if (created === path || realTarget(created, false) === path) return true;
  }
  return false;
}

/**
 * True when `target` is something this turn is allowed to remove: a path
 * under the generic `/tmp`-style roots, under THIS turn's own temp folder, or
 * a path this turn itself created (tracked in `scope.createdPaths`).
 *
 * A relative target is resolved against the shell's cwd at that point of the
 * command (the bash call's own cwd, moved by any `cd` before it). Both the
 * written path and the real one (symlinks followed) must qualify: a link in
 * /tmp that points at a project does not make the project a temp folder.
 */
function targetAllowed(target: string, cwd: string | null, scope?: TurnScope): boolean {
  if (target.split("/").includes("..")) return false;
  const abs = absoluteTarget(target, cwd);
  if (abs === null) return false;
  const real = realTarget(abs, followsLast(target));
  return real !== null && owned(abs, scope) && owned(real, scope);
}

type GlobTarget = { dir: string; prefix: string };

/**
 * An unquoted glob that only widens the LAST component past a literal prefix
 * (`/tmp/build-*`, `/tmp/mywork/*`): every match is `<dir>/<prefix>…`, so the
 * prefix is what is judged. Anything else (a glob in a folder, a bare `*`, a dot prefix that can
 * match `..`, braces, extglobs, `~`) is not one.
 */
function globTarget(word: Word): GlobTarget | null {
  const parts: WordPart[] = word.parts ?? [{ type: "Literal", value: word.value, text: word.text }];
  if (!parts.every((p) => p.type === "Literal")) return null;
  const value = parts.map((p) => (p as { value: string }).value).join("");
  if (value.includes("~") || value.endsWith("/")) return null;
  const slash = value.lastIndexOf("/");
  const dir = slash < 0 ? "." : value.slice(0, slash) || "/";
  const last = value.slice(slash + 1);
  const glob = last.search(/[*?[]/);
  // An empty prefix (`/tmp/mywork/*`) leaves the folder itself to be judged: `/tmp/*` is not a temp folder.
  if (/[*?[]/.test(dir) || glob < 0) return null;
  const prefix = last.slice(0, glob);
  return prefix.startsWith(".") ? null : { dir, prefix };
}

/** A glob target passes when its literal prefix sits under a temp root or the turn folder, symlinks followed. */
function globAllowed(glob: GlobTarget, cwd: string | null, scope?: TurnScope): boolean {
  if (glob.dir.split("/").includes("..")) return false;
  const dir = absoluteTarget(glob.dir, cwd);
  if (dir === null) return false;
  const realDir = realTarget(dir, true);
  if (realDir === null) return false;
  return owned(join(dir, glob.prefix), scope, false) && owned(join(realDir, glob.prefix), scope, false);
}

function isRootOrHome(target: string, cwd: string | null): boolean {
  const abs = absoluteTarget(target, cwd);
  if (abs === null) return false;
  const home = resolve(process.env.HOME ?? homedir());
  return [abs, realTarget(abs, followsLast(target))].some((p) => p === "/" || p === home);
}

/** Whether an rm option removes more than plain `rm` would: recursive, forced, or unknown. */
function harmfulOption(option: string): boolean {
  if (!option.startsWith("--")) return !HARMLESS_SHORT.test(option);
  // GNU accepts any unambiguous prefix of a long option (`--rec` is `--recursive`), so a
  // name is harmless only when it can be nothing but a harmless option.
  const name = option.slice(2).split("=")[0]!;
  return !HARMLESS_LONG.some((o) => o.startsWith(name));
}

/**
 * The verdict on one rm invocation, `args` being what follows `rm`. Options are
 * read wherever they sit (GNU permutes them: `rm dir -rf` is recursive) until
 * `--`. `feeder` marks an rm whose targets come from xargs or find.
 */
function rmVerdict(args: Word[], state: ShellState, cwd: string | null, feeder: boolean): string | null {
  let harmful = false;
  let unresolved = feeder;
  let optionsOver = false;
  const targets: string[] = [];
  const globs: GlobTarget[] = [];
  for (const word of args) {
    const values = wordValues(word, state, true);
    const glob = values === null && (optionsOver || !word.value.startsWith("-")) ? globTarget(word) : null;
    if (glob) { globs.push(glob); continue; }
    if (values === null) { harmful = true; unresolved = true; continue; }
    const value = values[0]!;
    // `-{r,f}` would reach rm as options: never read one as a target.
    if (values.length > 1 && !optionsOver && values.some((v) => v.startsWith("-"))) { harmful = true; unresolved = true; continue; }
    if (values.length === 1 && !optionsOver && value === "--") { optionsOver = true; continue; }
    if (values.length === 1 && !optionsOver && value.length > 1 && value.startsWith("-")) { harmful ||= harmfulOption(value); continue; }
    targets.push(...values.filter(Boolean));
  }
  if (targets.some((t) => isRootOrHome(t, cwd))) return REASON_ROOT;
  if (!harmful) return null;
  if (unresolved) return REASON_UNRESOLVED;
  const allowed = targets.every((t) => targetAllowed(t, cwd, state.scope)) && globs.every((g) => globAllowed(g, cwd, state.scope));
  return allowed ? null : REASON_FORCED;
}

function nestedScripts(parts: WordPart[] | undefined, found: Script[]): void {
  for (const part of parts ?? []) {
    if (part.type === "CommandExpansion" || part.type === "ProcessSubstitution") {
      if (part.script) found.push(part.script);
    } else if (part.type === "DoubleQuoted" || part.type === "LocaleString") {
      nestedScripts(part.parts, found);
    } else if (part.type === "BraceExpansion" || part.type === "ExtendedGlob") {
      nestedScripts(part.parts, found);
    } else if (part.type === "ParameterExpansion" && part.operand) {
      nestedScripts(part.operand.parts, found);
    }
  }
}

/**
 * Parts that can hold code `nestedScripts` does not reach: arithmetic, array
 * indexes, `${x/…}`, `${x:…}`. Inert parts (literals, quotes, plain `$x`) and
 * the ones it walks are not.
 */
function opaqueParts(parts: WordPart[] | undefined): boolean {
  return (parts ?? []).some((part) => {
    if (part.type === "ArithmeticExpansion") return true;
    if (part.type === "ParameterExpansion") return part.index !== undefined || !!part.slice || !!part.replace || opaqueParts(part.operand?.parts);
    if (part.type === "DoubleQuoted" || part.type === "LocaleString" || part.type === "BraceExpansion" || part.type === "ExtendedGlob") return opaqueParts(part.parts);
    return false;
  });
}

/** Every `$(…)`, backtick and `<(…)` inside these words runs too: each is judged in a subshell. */
function judgeNested(words: (Word | undefined)[], state: ShellState): string | null {
  const scripts: Script[] = [];
  // Code the walk cannot reach is unverifiable when it mentions rm.
  if (words.some((w) => w && opaqueParts(w.parts) && /\brm\b/.test(w.text))) return REASON_UNRESOLVED;
  for (const word of words) if (word) nestedScripts(word.parts, scripts);
  for (const script of scripts) {
    const verdict = judgeScript(script, { ...state });
    if (verdict) return verdict;
  }
  return null;
}

/** Shell code handed over as a string (`bash -c '…'`, `eval …`, a heredoc fed to a shell). */
function judgeSource(source: string, state: ShellState): string | null {
  const script = parse(source);
  if (script.errors?.length) return REASON_UNPARSED;
  return judgeScript(script, { ...state, source });
}

function changeDir(args: Word[], state: ShellState, name: string): void {
  if (name === "popd") { state.cwd = null; return; }
  const operands = args.filter((w) => !/^-[LPe@]+$/.test(w.value));
  if (operands.length === 0) { state.cwd = envValue("HOME", state); return; }
  const dir = literalWord(operands[0]!, state);
  if (dir === null || dir === "-") state.cwd = null;
  else if (isAbsolute(dir)) state.cwd = resolve(dir);
  else state.cwd = state.cwd ? resolve(state.cwd, dir) : null;
}

/**
 * Where a shell's own options end (`bash -e -o pipefail -c -- '…'`) and whether
 * `-c` was among them: the first operand is then the code, else a script file.
 */
function shellOperand(args: Word[], state: ShellState): { index: number; inline: boolean } {
  let inline = false;
  let i = 0;
  for (; i < args.length; i++) {
    const value = literalWord(args[i]!, state);
    if (value === null) break;
    if (value === "--" || value === "-") { i++; break; }
    if (!/^[-+]./.test(value)) break;
    if (value.startsWith("--")) {
      if (value === "--rcfile" || value === "--init-file") i++;
      continue;
    }
    if (/^-[a-zA-Z]*c/.test(value)) inline = true;
    if (/[oO]$/.test(value)) i++;
  }
  return { index: i, inline };
}

function judgeShell(args: Word[], state: ShellState): string | null {
  const { index, inline } = shellOperand(args, state);
  const operand = args[index];
  if (!operand) return null;
  const value = literalWord(operand, state);
  // `bash -c "$C"`, `bash <(echo rm …)`: the code that will run is not in the command.
  if (value === null) return mentionsRm(state) ? REASON_UNRESOLVED : null;
  return inline ? judgeSource(value, state) : null;
}

/** `env -S '…'` splits its string into the command it runs. */
function judgeEnvSplit(args: Word[], state: ShellState): string | null | undefined {
  const at = args.findIndex((w) => /^(-[a-zA-Z]*S|--split-string)/.test(w.value));
  if (at < 0) return undefined;
  const attached = args[at]!.value.replace(/^(-[a-zA-Z]*S|--split-string=?)/, "");
  const words = args.slice(at + 1).map((w) => literalWord(w, state));
  if (words.some((w) => w === null)) return mentionsRm(state) ? REASON_UNRESOLVED : null;
  return judgeSource([attached, ...words].filter(Boolean).join(" "), state);
}

/**
 * The verdict on `name args…` run by the shell or by a launcher in front of it.
 * Behind a launcher the command is the first word that is rm, a shell, eval
 * or another launcher (not `.`, which is find's folder far more often than a builtin): a shell found there is judged as a shell.
 */
function judgeInvocation(name: string, args: Word[], state: ShellState, cwd: string | null, feeder: boolean): string | null {
  if (name === "rm") return rmVerdict(args, state, cwd, feeder);
  if (SHELLS.has(name)) return judgeShell(args, { ...state, cwd });
  if (name === "eval") {
    const code = args.map((w) => literalWord(w, state));
    if (code.some((c) => c === null)) return mentionsRm(state) ? REASON_UNRESOLVED : null;
    return judgeSource(code.join(" "), { ...state, cwd });
  }
  if (SOURCE_COMMANDS.has(name)) {
    const file = args[0] ? literalWord(args[0], state) : "";
    return file === null && mentionsRm(state) ? REASON_UNRESOLVED : null;
  }
  if (!LAUNCHERS.has(name)) return null;
  if (name === "env") {
    const split = judgeEnvSplit(args, state);
    if (split !== undefined) return split;
  }
  const at = args.findIndex((w) => {
    const value = literalWord(w, state);
    if (value === null) return false;
    const inner = basename(value);
    return inner === "rm" || inner === "eval" || SHELLS.has(inner) || LAUNCHERS.has(inner);
  });
  if (at < 0) return null;
  // `env -C dir`, `sudo -D dir`: the command does not run where the shell is.
  const movedCwd = args.slice(0, at).some((w) => /^(-C|-D|--chdir)/.test(w.value));
  const inner = basename(literalWord(args[at]!, state)!);
  return judgeInvocation(inner, args.slice(at + 1), state, movedCwd ? null : cwd, feeder || TARGET_FEEDERS.has(name));
}

function judgeCommand(command: Command, state: ShellState): string | null {
  const words = [command.name, ...command.suffix, ...command.prefix.map((a) => a.value), ...command.redirects.map((r) => r.target)];
  const nested = judgeNested(words, state);
  if (nested) return nested;
  if (!command.name) return null;
  const nameValue = literalWord(command.name, state);
  const text = state.source.slice(command.pos, command.end);
  if (nameValue === null) return /\brm\b/.test(text) ? REASON_UNRESOLVED : null;
  const name = basename(nameValue);
  const args = command.suffix;
  if (name === "cd" || name === "pushd" || name === "popd") { changeDir(args, state, name); return null; }
  if (SHELLS.has(name) || name === "eval" || SOURCE_COMMANDS.has(name)) {
    for (const redirect of command.redirects) {
      if (redirect.content !== undefined) {
        const verdict = judgeSource(redirect.content, state);
        if (verdict) return verdict;
      }
    }
  }
  return judgeInvocation(name, args, state, state.cwd, false);
}

/** A shell at the end of a pipe runs whatever the pipe writes: unverifiable if the command mentions rm. */
function shellFedByPipe(node: Node, state: ShellState): boolean {
  if (node.type !== "Command" || !node.name) return false;
  const name = basename(node.name.value);
  if (!SHELLS.has(name) && !SOURCE_COMMANDS.has(name)) return false;
  const { index, inline } = shellOperand(node.suffix, state);
  const readsStdin = !inline && (node.suffix[index] === undefined || SOURCE_COMMANDS.has(name));
  return readsStdin && mentionsRm(state);
}

function judgeBranches(bodies: (Node | undefined)[], state: ShellState): string | null {
  for (const body of bodies) {
    if (!body) continue;
    const branch = { ...state };
    const verdict = judgeNode(body, branch);
    if (verdict) return verdict;
    // A cd that may or may not have run leaves the cwd unknown.
    if (branch.cwd !== state.cwd) state.cwd = null;
  }
  return null;
}

function judgeNode(node: Node, state: ShellState): string | null {
  switch (node.type) {
    case "Statement":
      return judgeNested(node.redirects.map((r) => r.target), state) ?? judgeNode(node.command, state);
    case "Command":
      return judgeCommand(node, state);
    case "Pipeline":
      for (let i = 0; i < node.commands.length; i++) {
        const element = node.commands[i]!;
        if (i > 0 && shellFedByPipe(element, state)) return REASON_UNRESOLVED;
        const verdict = judgeNode(element, { ...state });
        if (verdict) return verdict;
      }
      return null;
    case "AndOr":
    case "CompoundList":
      for (const child of node.commands) {
        const verdict = judgeNode(child, state);
        if (verdict) return verdict;
      }
      return null;
    case "Subshell":
      return judgeNode(node.body, { ...state });
    case "BraceGroup":
      return judgeNode(node.body, state);
    case "If":
      return judgeBranches([node.clause, node.then, node.else], state);
    case "While":
      return judgeBranches([node.clause, node.body], state);
    case "For":
    case "Select":
      return judgeNested(node.wordlist, state) ?? judgeBranches([node.body], state);
    case "Case":
      return judgeNested([node.word], state) ?? judgeBranches(node.items.map((item) => item.body), state);
    case "ArithmeticFor":
      return judgeBranches([node.body], state);
    case "Function":
    case "Coproc":
      return judgeBranches([node.body], state);
    default:
      // `[[ … ]]`, `(( … ))` and the rest are not walked: with rm in the command they cannot be cleared.
      return /\brm\b/.test(state.source.slice(node.pos, node.end)) ? REASON_UNRESOLVED : null;
  }
}

function judgeScript(script: Script, state: ShellState): string | null {
  for (const statement of script.commands) {
    const verdict = judgeNode(statement, state);
    if (verdict) return verdict;
  }
  return null;
}

/**
 * HOME, TMPDIR or TMP named bare anywhere (`HOME=…`, `for TMPDIR in …`,
 * `read HOME`, `printf -v TMP`, `export HOME`): their value is then not the
 * environment's. Only `$NAME` / `${NAME}` reads leave them trusted.
 */
function assignsGuardVariable(command: string): boolean {
  return /\b(HOME|TMPDIR|TMP)\b/.test(command.replace(/\$\{?(HOME|TMPDIR|TMP)\b/g, ""));
}

/**
 * Why this `bash` command must not run in `auto-apply` because of an rm in it,
 * or null. The command is parsed as the shell would parse it (`unbash`), so
 * every rm is found wherever it sits: after `&&`, in a subshell, in `$(…)`,
 * behind `sudo` or `xargs`, inside `bash -c '…'`. An rm that is recursive or
 * forced passes only when every target is a literal path, followed through
 * `cd` and symlinks, that the turn owns.
 */
function rmRefusal(command: string, scope?: TurnScope): string | null {
  const script = parse(command);
  // Fail-closed: what the parser cannot read, this guard cannot judge.
  if (script.errors?.length) return REASON_UNPARSED;
  const state: ShellState = {
    cwd: scope?.cwd ? resolve(scope.cwd) : null,
    envTainted: assignsGuardVariable(command),
    source: command,
    root: command,
    scope,
  };
  return judgeScript(script, state);
}

/*
 * THE GUARD THE PARSER REPLACED, KEPT AS A FLOOR. Text patterns on each
 * `;&|`-segment, as main had them before RT-12. The parser reads the shell far
 * better, but a reader can always miss a form (a launcher it does not know, code
 * in `[[ … ]]`, an interpreter's `-e`), and every miss would let through
 * something this floor stopped. So a command this floor refuses passes only
 * when `provenSafe` shows, in the strict sense below, that it is safe.
 */
const LEGACY_RM_FORCED = /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)/;
const LEGACY_RM_ROOT = /\brm\s+.*(\s|^)(\/|~|\$HOME)(\s|$)/;
const LEGACY_TEMP_ROOT = /^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)\/[^\s]+$/;

function legacyTargetAllowed(target: string, scope?: TurnScope): boolean {
  if (target.includes("..")) return false;
  const abs = isAbsolute(target) ? resolve(target) : scope?.cwd ? resolve(scope.cwd, target) : null;
  if (abs === null) return false;
  if (LEGACY_TEMP_ROOT.test(abs)) return true;
  if (scope?.tempDir && insideDir(abs, scope.tempDir)) return true;
  return scope?.createdPaths?.has(abs) ?? false;
}

function legacyRmTargets(args: string[]): string[] {
  const targets: string[] = [];
  let afterDashes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a) continue;
    if (/^\d*>>?$/.test(a)) { i++; continue; }
    if (/^\d*>>?\S/.test(a)) continue;
    if (!afterDashes && a === "--") { afterDashes = true; continue; }
    if (!afterDashes && a.startsWith("-")) continue;
    targets.push(a.replace(/^(["']?)\$\{?(?:TMPDIR|TMP)\}?(?=\/|["']?$)/, (m, q: string) => (q === "'" ? m : `${q}/tmp`)));
  }
  return targets;
}

function legacySegmentReason(segment: string, scope?: TurnScope): string | null {
  const forced = LEGACY_RM_FORCED.test(segment);
  const root = LEGACY_RM_ROOT.test(segment);
  if (!forced && !root) return null;
  const args = segment.slice(segment.search(/\brm\b/)).split(/\s+/).slice(1);
  const targets = legacyRmTargets(args).map((t) => t.replace(/^["']|["']$/g, ""));
  if (targets.length > 0 && targets.every((t) => legacyTargetAllowed(t, scope))) return null;
  return root ? REASON_ROOT : REASON_FORCED;
}

function legacyRmRefusal(command: string, scope?: TurnScope): string | null {
  for (const segment of command.split(/[;&|\n]+/)) {
    const reason = legacySegmentReason(segment, scope);
    if (reason) return reason;
  }
  return null;
}

/** Words that carry no code: literals, quotes, plain `$x`, plain braces. */
function inertParts(parts: WordPart[] | undefined): boolean {
  return (parts ?? []).every((part) => {
    if (part.type === "Literal" || part.type === "SingleQuoted" || part.type === "AnsiCQuoted" || part.type === "SimpleExpansion") return true;
    if (part.type === "DoubleQuoted" || part.type === "BraceExpansion") return inertParts(part.parts);
    return part.type === "ParameterExpansion" && plainParameter(part) !== null;
  });
}

type Proof = { shell: ShellState; spans: [number, number][] };

/**
 * One simple command, for `provenSafe`. Its rm (or `git rm`, `npm rm`, named
 * literally, nothing in front) is cleared when every target is literal and owned;
 * its span is then masked. Any other command is fine as long as its text never
 * says rm, which the caller checks on what is left. `cdCommits` says a `cd`
 * here surely ran before what follows (`cd x && …`); otherwise the cwd is unknown.
 */
function proveCommand(command: Command, proof: Proof, cdCommits: boolean): boolean {
  if (command.prefix.length > 0 || !command.name) return false;
  const words = [command.name, ...command.suffix, ...command.redirects.map((r) => r.target)];
  if (!words.every((w) => !w || inertParts(w.parts))) return false;
  const nameValue = literalWord(command.name, proof.shell);
  if (nameValue === null) return false;
  const name = basename(nameValue);
  const args = command.suffix;
  if (name === "cd") {
    const moved = { ...proof.shell };
    changeDir(args, moved, name);
    proof.shell.cwd = cdCommits ? moved.cwd : null;
    return true;
  }
  const firstArg = args[0] ? literalWord(args[0], proof.shell) : null;
  if (name === "rm") {
    if (rmVerdict(args, { ...proof.shell }, proof.shell.cwd, false) !== null) return false;
  } else if (!((name === "git" || name === "npm") && firstArg === "rm")) {
    return true;
  }
  proof.spans.push([command.pos, command.end]);
  return true;
}

function proveNode(node: Node, proof: Proof, cdCommits: boolean): boolean {
  switch (node.type) {
    case "Statement":
      return node.redirects.every((r) => !r.target || inertParts(r.target.parts)) && proveNode(node.command, proof, cdCommits);
    case "Command":
      return proveCommand(node, proof, cdCommits);
    case "Pipeline":
      // Each element runs in a subshell: a cd there moves nothing after it.
      return node.commands.every((c) => proveNode(c, { ...proof, shell: { ...proof.shell } }, false));
    case "AndOr": {
      // `a || cd x && rm` runs rm where the shell was when `a` succeeds: only a pure `&&` chain commits a cd.
      const chain = node.operators.every((o) => o === "&&");
      const before = proof.shell.cwd;
      const ok = node.commands.every((c, i) => proveNode(c, proof, chain && i < node.commands.length - 1));
      // After the chain, a failed cd leaves the shell where it was.
      if (proof.shell.cwd !== before) proof.shell.cwd = null;
      return ok;
    }
    case "CompoundList":
      return node.commands.every((c) => proveNode(c, proof, false));
    default:
      return false;
  }
}

/**
 * True only when the command is shown safe in the strict sense: it parses, it is
 * made of plain commands joined by `;`, `&&`, `||` or `|` with no nested code,
 * and every mention of rm is an rm, `git rm` or `npm rm` named literally whose
 * targets are literal paths the turn owns. Anything else is not proven.
 */
function provenSafe(command: string, scope?: TurnScope): boolean {
  const script = parse(command);
  if (script.errors?.length) return false;
  const proof: Proof = {
    shell: { cwd: scope?.cwd ? resolve(scope.cwd) : null, envTainted: assignsGuardVariable(command), source: command, root: command, scope },
    spans: [],
  };
  if (!script.commands.every((statement) => proveNode(statement, proof, false))) return false;
  let rest = command;
  for (const [start, end] of proof.spans) rest = rest.slice(0, start) + " ".repeat(end - start) + rest.slice(end);
  return !/\brm\b/.test(rest);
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
    // Blocked when the parser finds a danger, or when the pre-parser guard did and the parser cannot prove it safe.
    const legacy = legacyRmRefusal(cmd, scope);
    const what = rmRefusal(cmd, scope) ?? (legacy && !provenSafe(cmd, scope) ? legacy : null);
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
