/**
 * The rm guard of `auto-apply` (RT-07, RT-12), split out of `permissions.ts`.
 *
 * Two halves. The PARSER reads the command as the shell would (`unbash`) and
 * refuses every rm it finds that is recursive or forced on something the turn
 * does not own, wherever it sits. The FLOOR is the text guard that came before
 * it: a command the floor refuses passes only when the parser PROVES it safe in
 * a strict sense. So a form the parser misreads can never get through where the
 * floor stopped it (card 41206288).
 */

import { basename, dirname, isAbsolute, join, resolve } from "path";
import { existsSync, realpathSync, statSync } from "fs";
import { parse, type Command, type Node, type Redirect, type Script, type Word, type WordPart } from "unbash";
import { homedir } from "os";
import type { TurnScope } from "./permissions";
import { REASON_PUSH, rewritesRemote } from "./push-guard";
import { REASON_FORCED, REASON_ROOT, buildOutputInWorktree, insideDir, legacyRmRefusal, proveSshRm, underErasableFolder } from "./rm-guard-allow";
import { arithmeticWord, assignsArray, evaluatedArgumentCode, evaluatesArguments, hiddenCode, literalCode, looksDestructive, nestedScripts, opaqueCommandIndex, opaqueParts, plainEscapes, sshRemoteWords, strandedSubstitution, testArithmeticWords, testWords, wordSkeleton } from "./rm-guard-opaque";
import { namesStdin, outputFeed, redirectFeeds, redirectWords, type Feed } from "./rm-guard-stdin";

const TEMP_ROOT = /^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)\/.+$/;

const REASON_UNRESOLVED = "rm con un bersaglio o un'opzione che non si risolve in un percorso letterale";
const REASON_OPAQUE = "comando dal nome non letterale con opzioni -r/-f o bersagli fuori dal progetto: non si sa cosa esegue";
const REASON_UNPARSED = "comando che non si riesce ad analizzare";
/** Array assignments handed to a command, each read again inside the one before, past which the walk stops (its stack). */
const MAX_ARRAY_NESTING = 4;
/** How many times one command may hand text on stdin to a shell: each is judged again, and shells inside that text multiply. */
const MAX_FED_SHELLS = 64;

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
  /** Array assignments handed to a command (`declare x=(…)`) read again around this point. */
  arrays: number;
  /** The text on stdin at this point, as far as the command shows it; empty when nothing in the command feeds it. */
  stdin: Feed[];
  /** Shells fed from stdin so far, one count for the whole command. */
  fed: { count: number };
  /** Where the nearest redirect list after a compound command starts, in `source`; null without one. */
  redirectAt: number | null;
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
  if (includeCreated && (buildOutputInWorktree(path, scope?.worktreeRoot) || underErasableFolder(path, scope?.deletableFolders))) return true;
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

/** Every `$(…)`, backtick and `<(…)` in these words runs too, in arithmetic and `[[ ]]` as well: each judged as on its own. */
function judgeNested(words: (Word | undefined)[], state: ShellState): string | null {
  const scripts: Script[] = [];
  for (const word of words) if (word) nestedScripts(word.parts, scripts);
  for (const script of scripts) {
    const verdict = judgeScript(script, { ...state });
    if (verdict) return verdict;
  }
  for (const source of words.map((w) => w && strandedSubstitution(w))) {
    const verdict = source ? judgeSource(source, state) : null;
    if (verdict) return verdict;
  }
  if (words.some((w) => w && hiddenCode(w.parts))) return REASON_UNPARSED;
  // Text bash reads again as arithmetic or as a pattern is not cleared when it names rm.
  if (words.some((w) => w && opaqueParts(w.parts) && /\brm\b/.test(w.text))) return REASON_UNRESOLVED;
  return null;
}

/** What is left of a node once its code was judged harmless: with rm in its text it is not cleared. */
function mentionsRmIn(node: { pos: number; end: number }, state: ShellState): string | null {
  return /\brm\b/.test(state.source.slice(node.pos, node.end)) ? REASON_UNRESOLVED : null;
}

/** `declare -a x=($(…))`, `local`, `export`: the parser keeps such an argument as text, bash expands its elements. */
function judgeArrayArguments(args: Word[], state: ShellState): string | null {
  for (const word of args) {
    if (!assignsArray(word.text)) continue;
    if (state.arrays >= MAX_ARRAY_NESTING) return REASON_UNPARSED;
    const verdict = judgeSource(word.text, { ...state, arrays: state.arrays + 1 });
    if (verdict) return verdict;
  }
  return null;
}

/** A command nobody can name, run with arguments that look destructive. */
function judgeOpaqueRun(args: Word[], state: ShellState, cwd: string | null): string | null {
  return looksDestructive(args, (w) => literalWord(w, state), (t) => targetAllowed(t, cwd, state.scope), cwd) ? REASON_OPAQUE : null;
}

/** Code given as words that are not all literal: each unknown piece is read as an opaque variable, so a command word made of one is judged too. */
function judgeOpaqueSource(words: Word[], state: ShellState): string | null {
  const source = words.map(wordSkeleton).join(" ");
  const script = parse(source);
  const verdict = script.errors?.length ? null : judgeScript(script, { ...state, source, redirectAt: null });
  return verdict ?? (words.some((w) => literalWord(w, state) === null) && mentionsRm(state) ? REASON_UNRESOLVED : null);
}

/** Shell code handed over as a string (`bash -c '…'`, `eval …`, a heredoc fed to a shell). */
function judgeSource(source: string, state: ShellState): string | null {
  const script = parse(source);
  if (script.errors?.length) return REASON_UNPARSED;
  return judgeScript(script, { ...state, source, redirectAt: null });
}

/**
 * The text a shell reads from stdin, judged as the commands it is. Text the
 * guard could not read in full is judged for what it shows, and refused when
 * the command names rm, quotes and backslashes inside the name put aside.
 */
function judgeStdin(state: ShellState): string | null {
  for (const feed of state.stdin) {
    if (++state.fed.count > MAX_FED_SHELLS) return REASON_UNPARSED;
    const inner: ShellState = { ...state, stdin: [], source: feed.source, redirectAt: null };
    const script = parse(feed.source);
    if (feed.known && script.errors?.length) return REASON_UNPARSED;
    const verdict = script.errors?.length ? null : judgeScript(script, inner);
    if (verdict) return verdict;
    if (!feed.known && /\brm\b/.test(state.root.replace(/['"\\]/g, ""))) return REASON_UNRESOLVED;
  }
  return null;
}

/** Judges what runs under these redirects: their own words, then `run` with the text they put on stdin. */
function judgeRedirected(redirects: Redirect[], state: ShellState, run: () => string | null): string | null {
  const verdict = judgeNested(redirectWords(redirects), state);
  if (verdict) return verdict;
  // `state` is shared with what follows (a `cd` in a group stays): put back what is only true in here.
  const { stdin, redirectAt } = state;
  state.stdin = redirectFeeds(redirects, (w) => literalWord(w, state)) ?? stdin;
  state.redirectAt = redirects[0]?.pos ?? redirectAt;
  const inside = run();
  state.stdin = stdin;
  state.redirectAt = redirectAt;
  return inside;
}

/**
 * `(( … )) > f`: unbash 4 gives such a node the position and the text of what
 * follows the redirect. The real one ends where the redirects start, so every
 * `((` before them that reads as one arithmetic command up to there is judged:
 * the real one is always among those.
 */
function judgeDisplacedArithmetic(state: ShellState): string | null {
  const before = state.redirectAt === null ? "" : state.source.slice(0, state.redirectAt).trimEnd();
  let found = false;
  for (let at = before.endsWith("))") ? before.lastIndexOf("((") : -1; at >= 0; at = at > 0 ? before.lastIndexOf("((", at - 1) : -1) {
    const text = before.slice(at);
    const script = parse(text);
    const node = script.commands[0]?.command;
    if (script.errors?.length || script.commands.length !== 1 || node?.type !== "ArithmeticCommand" || node.end !== text.length) continue;
    found = true;
    const verdict = judgeScript(script, { ...state, source: text, redirectAt: null });
    if (verdict) return verdict;
  }
  return found ? null : REASON_UNPARSED;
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
 * With `-s` the operands are only arguments: the code comes from stdin.
 */
function shellOperand(args: Word[], state: ShellState): { index: number; inline: boolean; stdin: boolean } {
  let inline = false;
  let stdin = false;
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
    if (/^-[a-zA-Z]*s/.test(value)) stdin = true;
    if (/[oO]$/.test(value)) i++;
  }
  return { index: i, inline, stdin: stdin && !inline };
}

function judgeShell(args: Word[], state: ShellState): string | null {
  const { index, inline, stdin } = shellOperand(args, state);
  const operand = args[index];
  if (!operand) return judgeStdin(state);
  const value = literalWord(operand, state);
  const fed = stdin || (!inline && (value === null || namesStdin(value))) ? judgeStdin(state) : null;
  if (fed) return fed;
  // `bash -c "$C"`, `bash <(echo rm …)`: the code that will run is not in the command.
  if (value === null) return inline ? judgeOpaqueSource([operand], state) : mentionsRm(state) ? REASON_UNRESOLVED : null;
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
  if (name === "ssh") return judgeSsh(args, state, false);
  if (SHELLS.has(name)) return judgeShell(args, { ...state, cwd });
  if (name === "eval") {
    const code = args.map((w) => literalWord(w, state));
    if (code.some((c) => c === null)) return judgeOpaqueSource(args, { ...state, cwd });
    return judgeSource(code.join(" "), { ...state, cwd });
  }
  if (SOURCE_COMMANDS.has(name)) {
    const file = args[0] ? literalWord(args[0], state) : "";
    if (file && namesStdin(file)) return judgeStdin({ ...state, cwd });
    return file === null && mentionsRm(state) ? REASON_UNRESOLVED : null;
  }
  if (evaluatedArgumentCode(name, args)) return REASON_UNPARSED;
  if (!LAUNCHERS.has(name)) return null;
  if (name === "env") {
    const split = judgeEnvSplit(args, state);
    if (split !== undefined) return split;
  }
  const at = args.findIndex((w) => {
    const value = literalWord(w, state);
    if (value === null) return false;
    const inner = basename(value);
    return inner === "rm" || inner === "ssh" || inner === "eval" || SHELLS.has(inner) || LAUNCHERS.has(inner) || evaluatesArguments(inner);
  });
  if (at < 0) { // `env $X -rf /etc`: an opaque word where the command goes
    const opaque = opaqueCommandIndex(name, args, (w) => literalWord(w, state));
    return opaque < 0 ? null : judgeOpaqueRun(args.slice(opaque + 1), state, cwd);
  }
  // `env -C dir`, `sudo -D dir`: the command does not run where the shell is.
  const movedCwd = args.slice(0, at).some((w) => /^(-C|-D|--chdir)/.test(w.value));
  const inner = basename(literalWord(args[at]!, state)!);
  return judgeInvocation(inner, args.slice(at + 1), state, movedCwd ? null : cwd, feeder || TARGET_FEEDERS.has(name));
}

/**
 * `ssh [options] host command…`: the remote shell joins the arguments with spaces and parses them again, so
 * they go through the same parser and floor as a local command. Where the host ends is not read (options
 * take values), so every suffix of the arguments is judged: the host itself is a harmless command word.
 * The remote machine owns none of this turn's folders, so no allowance of the local scope applies there;
 * the one way through is `proveSshRm`, a closed list of plain absolute paths under a listed folder.
 */
function judgeSsh(args: Word[], state: ShellState, mayProve: boolean): string | null {
  const values = args.map((w) => plainWord(w, state));
  if (mayProve && values.every((v): v is string => v !== null) && proveSshRm(values, state.scope)) return null;
  const words = args.map((w) => literalWord(w, state));
  const remote: ShellState = { ...state, cwd: null, redirectAt: null, scope: undefined };
  const remoteWords = sshRemoteWords(args, (w) => literalWord(w, state));
  // With no command the remote login shell runs what it reads.
  const fed = remoteWords.length ? null : judgeStdin(remote);
  if (fed) return fed;
  if (words.some((w) => w === null)) {
    if (mentionsRm(state)) return REASON_UNRESOLVED;
    // `ssh host '$X -rf /etc'`, `ssh host $X -rf /etc`: only an opaque command word on the remote side is judged here, and the text sent to it.
    const verdict = remoteWords.length ? judgeOpaqueSource(remoteWords, remote) : null;
    return verdict === REASON_OPAQUE || state.stdin.length ? verdict : null;
  }
  for (let k = 0; k < words.length; k++) {
    const source = words.slice(k).join(" ");
    const script = parse(source);
    if (script.errors?.length) return REASON_UNPARSED;
    const verdict = judgeScript(script, { ...remote, source });
    if (verdict) return verdict;
  }
  return null;
}

function judgeCommand(command: Command, state: ShellState): string | null {
  // `a[$(…)]=1`: bash expands the index of an assignment too.
  const indexes = command.prefix.map((a): Word | undefined => (a.index !== undefined ? { text: a.index, value: plainEscapes(a.index), pos: a.pos, end: a.end, parts: a.indexParts ?? undefined } : undefined));
  // `x=($(…))`: the elements of an array are expanded when it is assigned.
  const elements = command.prefix.flatMap((a) => a.array ?? []);
  const words = [command.name, ...command.suffix, ...command.prefix.map((a) => a.value), ...indexes, ...elements, ...redirectWords(command.redirects)];
  // An index, or an element `[i]=v` of an array list, is arithmetic: text with code in it is not read.
  const evaluated = [...indexes, ...elements.filter((w) => w.text.startsWith("["))].some(literalCode);
  const nested = judgeNested(words, state) ?? judgeArrayArguments(command.suffix, state) ?? (evaluated ? REASON_UNPARSED : null);
  if (nested) return nested;
  if (!command.name) return null;
  if (!state.scope?.leasedPushIsReviewed && rewritesRemote([command.name, ...command.suffix].map((w) => w.value))) return REASON_PUSH;
  const nameValue = literalWord(command.name, state);
  // A command word that is not a literal ($(…), backticks, a variable, a glob) can be anything, rm included: asked when it mentions rm or its arguments look destructive; a lone `[` is `test`.
  if (nameValue === null) return /\brm\b/.test(state.source.slice(command.pos, command.end)) ? REASON_UNRESOLVED : command.name.text === "[" ? null : judgeOpaqueRun(command.suffix, state, state.cwd);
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
  const own = redirectFeeds(command.redirects, (w) => literalWord(w, state));
  const fed: ShellState = own ? { ...state, stdin: own } : state;
  if (name === "ssh") return judgeSsh(args, fed, command.redirects.length === 0);
  return judgeInvocation(name, args, fed, state.cwd, false);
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
      return judgeRedirected(node.redirects, state, () => judgeNode(node.command, state));
    case "Command":
      return judgeCommand(node, state);
    case "Pipeline": {
      let stdin = state.stdin;
      for (let i = 0; i < node.commands.length; i++) {
        const element = node.commands[i]!;
        if (i > 0 && shellFedByPipe(element, state)) return REASON_UNRESOLVED;
        const verdict = judgeNode(element, { ...state, stdin });
        if (verdict) return verdict;
        stdin = [outputFeed(element, stdin, (w) => literalWord(w, state))];
      }
      return null;
    }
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
      return judgeNested([node.word], state) ?? judgeNested(node.items.flatMap((item) => item.pattern), state) ?? judgeBranches(node.items.map((item) => item.body), state);
    case "ArithmeticFor": {
      const header = [node.initialize, node.test, node.update].map((e) => e && arithmeticWord(e, state.source.slice(e.pos, e.end)));
      return judgeNested(header, state) ?? judgeBranches([node.body], state);
    }
    case "TestCommand":
      return judgeNested(testWords(node.expression), state) ?? (testArithmeticWords(node.expression).some(literalCode) ? REASON_UNPARSED : null) ?? mentionsRmIn(node, state);
    case "ArithmeticCommand":
      if (!state.source.startsWith("((", node.pos) || (state.redirectAt !== null && node.pos >= state.redirectAt)) return judgeDisplacedArithmetic(state);
      return judgeNested([arithmeticWord(node.expression, node.body)], state) ?? mentionsRmIn(node, state);
    case "Function":
    case "Coproc":
      return judgeRedirected(node.redirects, state, () => judgeBranches([node.body], state));
    default:
      // A node this walk does not know: with rm in the command it cannot be cleared.
      return mentionsRmIn(node, state);
  }
}

function judgeScript(script: Script & { source?: string }, outer: ShellState): string | null {
  // A script rebuilt from backticks owns its text: its positions index that, not the caller's.
  const state = script.source === undefined ? outer : { ...outer, source: script.source, redirectAt: null };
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
    arrays: 0,
    stdin: [],
    fed: { count: 0 },
    redirectAt: null,
    scope,
  };
  return judgeScript(script, state);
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

/** Parts with no expansion at all: plain or quoted text, no variable, `~` or glob. */
function plainParts(parts: WordPart[]): boolean {
  return parts.every((part) => {
    if (part.type === "SingleQuoted" || part.type === "AnsiCQuoted") return true;
    if (part.type === "Literal") return !/[~*?[]/.test(part.text);
    return part.type === "DoubleQuoted" && part.parts.every((child) => child.type === "Literal");
  });
}

/** The text of a word with no expansion in it, or null. */
function plainWord(word: Word, state: ShellState): string | null {
  const parts: WordPart[] = word.parts ?? [{ type: "Literal", value: word.value, text: word.text }];
  return plainParts(parts) ? literalWord(word, state) : null;
}

/** Where a command named by its full path may live: the system's, never one the agent wrote. */
const SYSTEM_BIN = /^\/(usr\/(local\/)?)?s?bin\/[^/]+$|^\/opt\/homebrew\/bin\/[^/]+$/;
/** Commands with no effect on the folders: they may sit next to a proven rm. */
const NEUTRAL_COMMANDS = new Set(["echo", "true", "mkdir", "ls", "touch"]);
/** The only `git rm` options the proof reads, matched exactly: git takes any prefix (`--forc` is `--force`). */
const GIT_RM_OPTIONS = new Set(["--cached", "-r", "-q", "--quiet"]);
const NPM_RM_VERBS = new Set(["rm", "uninstall"]);
const NPM_RM_OPTIONS = new Set(["-g", "--global", "--save", "--no-save", "--save-dev", "-D"]);
const NPM_PACKAGE = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/** An rm the proof clears: options among -r -R -f -v -d, every expanded target owned by the turn, symlinks followed. */
function proveRm(args: Word[], shell: ShellState): boolean {
  let optionsOver = false;
  let targets = 0;
  for (const word of args) {
    const values = wordValues(word, shell, true);
    if (values === null) {
      const glob = optionsOver || !word.value.startsWith("-") ? globTarget(word) : null;
      if (!glob || !globAllowed(glob, shell.cwd, shell.scope)) return false;
      targets++;
      continue;
    }
    if (values.length === 1 && !optionsOver && values[0] === "--") { optionsOver = true; continue; }
    if (values.length === 1 && !optionsOver && values[0]!.startsWith("-")) {
      if (!/^-[rRfvd]+$/.test(values[0]!)) return false;
      continue;
    }
    if (!optionsOver && values.some((v) => v.startsWith("-"))) return false;
    if (!values.every((v) => v !== "" && targetAllowed(v, shell.cwd, shell.scope))) return false;
    targets += values.length;
  }
  return targets > 0;
}

/** `git rm --cached` on literal paths: it drops index entries, never a file on disk. */
function proveGitRm(values: string[]): boolean {
  let cached = false;
  let optionsOver = false;
  for (const value of values) {
    if (!optionsOver && value === "--") { optionsOver = true; continue; }
    if (!optionsOver && value.startsWith("-")) {
      if (!GIT_RM_OPTIONS.has(value)) return false;
      cached ||= value === "--cached";
    }
  }
  return cached;
}

/** `npm rm` / `npm uninstall` on package names: npm's own uninstall, not rm. */
function proveNpmRm(values: string[]): boolean {
  return values.every((v) => (v.startsWith("-") ? NPM_RM_OPTIONS.has(v) : NPM_PACKAGE.test(v)));
}

/** A cd whose landing is known: one absolute literal folder, no option, no `..`, that exists already. */
function provenCdTarget(args: Word[], shell: ShellState): string | null {
  if (args.length !== 1) return null;
  const dir = plainWord(args[0]!, shell);
  if (dir === null || !isAbsolute(dir) || dir.split("/").includes("..")) return null;
  try {
    const real = realpathSync(dir);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * One simple command, for `provenSafe`, against a CLOSED list: an owned rm, `git rm --cached`,
 * `npm rm`, a cd to an absolute folder that exists, a neutral command. Anything else (builtin,
 * eval, export, set, ln, a relative cd, …) fails the proof and the floor decides, so a form
 * misread here can only be refused. A cleared rm's span is masked; `cdCommits` says a cd here
 * surely ran before what follows (`cd x && …`); otherwise the cwd is unknown.
 */
function proveCommand(command: Command, proof: Proof, cdCommits: boolean): boolean {
  if (command.prefix.length > 0 || !command.name) return false;
  const words = [command.name, ...command.suffix, ...command.redirects.map((r) => r.target)];
  if (!words.every((w) => !w || inertParts(w.parts))) return false;
  const nameValue = plainWord(command.name, proof.shell);
  if (nameValue === null || (nameValue.includes("/") && !SYSTEM_BIN.test(nameValue))) return false;
  const name = basename(nameValue);
  const args = command.suffix;
  if (name === "cd") {
    const landing = provenCdTarget(args, proof.shell);
    if (landing === null) return false;
    proof.shell.cwd = cdCommits ? landing : null;
    return true;
  }
  if (name === "rm") {
    if (!proveRm(args, proof.shell)) return false;
    proof.spans.push([command.pos, command.end]);
    return true;
  }
  const values = args.map((w) => plainWord(w, proof.shell));
  if (!values.every((v): v is string => v !== null)) return false;
  if (NEUTRAL_COMMANDS.has(name)) return true;
  const cleared =
    // A redirect on ssh writes a LOCAL file (`ssh h rm -r /srv/a>/home/u/x.db`), so none is allowed.
    (name === "ssh" && command.redirects.length === 0 && proveSshRm(values, proof.shell.scope)) ||
    (name === "git" && values[0] === "rm" && proveGitRm(values.slice(1))) ||
    (name === "npm" && NPM_RM_VERBS.has(values[0] ?? "") && proveNpmRm(values.slice(1)));
  if (!cleared) return false;
  proof.spans.push([command.pos, command.end]);
  return true;
}

function proveNode(node: Node, proof: Proof, cdCommits: boolean): boolean {
  switch (node.type) {
    case "Statement":
      return node.redirects.every((r) => !r.target || inertParts(r.target.parts)) && proveNode(node.command, proof, cdCommits);
    case "Command":
      return proveCommand(node, proof, cdCommits);
    case "Pipeline": {
      // bash runs each element in a subshell, zsh runs the last in the current one:
      // a cd there leaves the cwd unknown.
      const shells = node.commands.map(() => ({ ...proof.shell }));
      const ok = node.commands.every((c, i) => proveNode(c, { ...proof, shell: shells[i]! }, false));
      if (shells.some((sh) => sh.cwd !== proof.shell.cwd)) proof.shell.cwd = null;
      return ok;
    }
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
    shell: { cwd: scope?.cwd ? resolve(scope.cwd) : null, envTainted: assignsGuardVariable(command), source: command, root: command, arrays: 0, stdin: [], fed: { count: 0 }, redirectAt: null, scope },
    spans: [],
  };
  if (!script.commands.every((statement) => proveNode(statement, proof, false))) return false;
  let rest = command;
  for (const [start, end] of proof.spans) rest = rest.slice(0, start) + " ".repeat(end - start) + rest.slice(end);
  return !/\brm\b/.test(rest);
}

/**
 * Why this `bash` command must not run in `auto-apply` because of an rm in it,
 * or null: refused when the parser finds a danger, or when the floor refuses it
 * and the parser cannot prove it safe.
 */
export function rmGuardRefusal(command: string, scope?: TurnScope): string | null {
  const floor = legacyRmRefusal(command, scope);
  return rmRefusal(command, scope) ?? (floor && !provenSafe(command, scope) ? floor : null);
}
