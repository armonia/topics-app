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
  { re: />\s*\/dev\/(sd|disk)/, what: "scrittura su un device" },
  // Il caso che ha fatto storia altrove: cancellare la home o la radice.
];

const TEMP_ROOT = /^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)\/.+$/;

const REASON_ROOT = "rm sulla radice o sulla home";
const REASON_FORCED = "rm ricorsivo o forzato";
const REASON_UNRESOLVED = "rm con un bersaglio o un'opzione che non si risolve in un percorso letterale";
const REASON_UNPARSED = "comando con rm che non si riesce ad analizzare";

/** Variables a target may start with, resolved from the environment the agent's shell inherits. */
const KNOWN_VARS = new Set(["HOME", "TMPDIR", "TMP"]);
/** Interpreters that run a string or their stdin as shell code. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Commands that feed rm targets nobody wrote in the command line. */
const TARGET_FEEDERS = new Set(["xargs", "find", "parallel"]);
/** Commands whose arguments are text, never a command to run. */
const TEXT_ONLY = new Set(["echo", "printf", "grep", "rg"]);
/** rm options that remove nothing more than plain `rm` does. */
const HARMLESS_LONG = ["interactive", "verbose", "dir", "one-file-system", "preserve-root", "help", "version"];
const HARMFUL_LONG = ["recursive", "force", "no-preserve-root"];
const HARMLESS_SHORT = /^-[idvI]+$/;

type ShellState = {
  /** Where a relative path lands; null once a `cd` went somewhere this guard cannot name. */
  cwd: string | null;
  /** True when the command assigns HOME, TMPDIR or TMP: their value is then unknown. */
  envTainted: boolean;
  source: string;
  scope?: TurnScope;
};

function envValue(name: string, state: ShellState): string | null {
  if (state.envTainted || !KNOWN_VARS.has(name)) return null;
  const value = name === "HOME" ? process.env.HOME ?? homedir() : process.env[name];
  return value && isAbsolute(value) ? value : null;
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
  const parts: WordPart[] = word.parts ?? [{ type: "Literal", value: word.value, text: word.text }];
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.type === "Literal") {
      if (/[*?[]/.test(part.value)) return null;
      let value = part.value;
      if (part.text.includes("~")) {
        const home = i === 0 && /^~(\/|$)/.test(part.text) ? envValue("HOME", state) : null;
        if (home === null) return null;
        value = home + value.slice(1);
      }
      out += value;
    } else if (part.type === "SingleQuoted" || part.type === "AnsiCQuoted") {
      out += part.value;
    } else if (part.type === "DoubleQuoted") {
      for (const child of part.parts) {
        if (child.type === "Literal") { out += child.value; continue; }
        const name = plainParameter(child);
        const value = name !== null && out === "" ? envValue(name, state) : null;
        if (value === null) return null;
        out += value;
      }
    } else {
      const name = plainParameter(part);
      const value = name !== null && out === "" ? envValue(name, state) : null;
      // Unquoted, a value with blanks or glob characters would split or expand.
      if (value === null || /[\s*?[]/.test(value)) return null;
      out += value;
    }
  }
  return out;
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

function owned(path: string, scope?: TurnScope): boolean {
  if (TEMP_ROOT.test(path)) return true;
  if (scope?.tempDir) {
    if (insideDir(path, scope.tempDir)) return true;
    // The real folder counts only while it is still a temp folder (macOS: /var -> /private/var).
    const realTemp = realTarget(resolve(scope.tempDir), true);
    if (realTemp && TEMP_ROOT.test(realTemp) && insideDir(path, realTemp)) return true;
  }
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

function isRootOrHome(target: string, cwd: string | null): boolean {
  const abs = absoluteTarget(target, cwd);
  if (abs === null) return false;
  const home = resolve(process.env.HOME ?? homedir());
  return [abs, realTarget(abs, followsLast(target))].some((p) => p === "/" || p === home);
}

/** Whether an rm option removes more than plain `rm` would: recursive, forced, or unknown. */
function harmfulOption(option: string): boolean {
  if (!option.startsWith("--")) return !HARMLESS_SHORT.test(option);
  // GNU accepts any unambiguous prefix of a long option: `--rec` is `--recursive`.
  const name = option.slice(2).split("=")[0]!;
  return !HARMLESS_LONG.some((o) => o.startsWith(name)) || HARMFUL_LONG.some((o) => o.startsWith(name));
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
  for (const word of args) {
    const value = literalWord(word, state);
    if (value === null) { harmful = true; unresolved = true; continue; }
    if (!optionsOver && value === "--") { optionsOver = true; continue; }
    if (!optionsOver && value.length > 1 && value.startsWith("-")) { harmful ||= harmfulOption(value); continue; }
    if (value) targets.push(value);
  }
  if (targets.some((t) => isRootOrHome(t, cwd))) return REASON_ROOT;
  if (!harmful) return null;
  if (unresolved) return REASON_UNRESOLVED;
  return targets.every((t) => targetAllowed(t, cwd, state.scope)) ? null : REASON_FORCED;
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

/** Every `$(…)`, backtick and `<(…)` inside these words runs too: each is judged in a subshell. */
function judgeNested(words: (Word | undefined)[], state: ShellState): string | null {
  const scripts: Script[] = [];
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
  if (script.errors?.length) return /\brm\b/.test(source) ? REASON_UNPARSED : null;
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
  if (name === "rm") return rmVerdict(args, state, state.cwd, false);
  if (name === "cd" || name === "pushd" || name === "popd") { changeDir(args, state, name); return null; }
  if (SHELLS.has(name) || name === "eval") {
    for (const redirect of command.redirects) {
      if (redirect.content !== undefined) {
        const verdict = judgeSource(redirect.content, state);
        if (verdict) return verdict;
      }
    }
    const codeAt = name === "eval" ? 0 : args.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w.value)) + 1;
    if (codeAt > 0 || name === "eval") {
      const code = args.slice(codeAt, name === "eval" ? undefined : codeAt + 1).map((w) => literalWord(w, state));
      if (code.some((c) => c === null)) return /\brm\b/.test(text) ? REASON_UNRESOLVED : null;
      return judgeSource(code.join(" "), state);
    }
  }
  if (TEXT_ONLY.has(name)) return null;
  // A wrapper (`sudo`, `env`, `nohup`, `xargs`, `find -exec`, `git`) that runs rm: the words after it are rm's.
  const rmAt = args.findIndex((w) => basename(w.value) === "rm");
  if (rmAt < 0) return null;
  // `env -C dir`, `git -C dir`: the rm does not run where the shell is.
  const movedCwd = args.slice(0, rmAt).some((w) => /^(-C|--chdir)/.test(w.value));
  return rmVerdict(args.slice(rmAt + 1), state, movedCwd ? null : state.cwd, TARGET_FEEDERS.has(name));
}

/** A shell at the end of a pipe runs whatever the pipe writes: unverifiable if it mentions rm. */
function shellFedByPipe(node: Node, state: ShellState): boolean {
  if (node.type !== "Command" || !node.name) return false;
  const name = basename(node.name.value);
  const readsStdin = SHELLS.has(name) && !node.suffix.some((w) => !w.value.startsWith("-") || /^-[a-z]*c/.test(w.value));
  return readsStdin && /\brm\b/.test(state.source);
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
      return null;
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
 * Why this `bash` command must not run in `auto-apply` because of an rm in it,
 * or null. The command is parsed as the shell would parse it (`unbash`), so
 * every rm is found wherever it sits: after `&&`, in a subshell, in `$(…)`,
 * behind `sudo` or `xargs`, inside `bash -c '…'`. An rm that is recursive or
 * forced passes only when every target is a literal path, followed through
 * `cd` and symlinks, that the turn owns.
 */
function rmRefusal(command: string, scope?: TurnScope): string | null {
  const script = parse(command);
  if (script.errors?.length) return /\brm\b/.test(command) ? REASON_UNPARSED : null;
  const state: ShellState = {
    cwd: scope?.cwd ? resolve(scope.cwd) : null,
    envTainted: /\b(HOME|TMPDIR|TMP)\+?=/.test(command),
    source: command,
    scope,
  };
  return judgeScript(script, state);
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
    const what = rmRefusal(cmd, scope);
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
