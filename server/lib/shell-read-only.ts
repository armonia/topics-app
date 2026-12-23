/**
 * Shell commands the permission reviewer lets through without asking the model:
 * pure reads, from a CLOSED list. The command is parsed as the shell would parse
 * it (`unbash`), and anything this file does not recognise is not a read: it
 * goes to the model. So a missing case costs a few seconds, never a permission.
 *
 * Every word must be literal: no variable, substitution, glob or brace, because
 * their value is not in the text. No environment prefix, no wrapper, no path in
 * front of the command name. Tests and checks are not here: they run code.
 */
import { parse, type Command, type Node, type Redirect, type Word, type WordPart } from "unbash";

/** Where secrets live, or a word that names one. Matched on every word, a search pattern included. */
const SECRET_WORD = new RegExp(
  [
    String.raw`(^|[/:=@])\.(ssh|aws|gnupg|env|envrc|netrc|npmrc|pypirc|pgpass|docker|kube|dev\.vars|config|codex|claude\.json|claude/settings)`,
    String.raw`\.env\b`,
    String.raw`\bid_(rsa|dsa|ecdsa|ed25519)`,
    String.raw`\.(pem|key|p8|p12|pfx|jks|asc|keystore|ovpn)$`,
    String.raw`\.git/config`,
    String.raw`auth\.json|hosts\.yml|_history\b|/proc/|authorized_keys`,
    String.raw`secret|credential|token|passw|private[-_]?key|api[-_]?key|keychain`,
  ].join("|"),
  "i",
);

/** The text of a word with nothing to expand in it, or null. A leading `~/` stays as written. */
export function literalValue(word: Word): string | null {
  const plain = (part: WordPart): boolean => {
    if (part.type === "SingleQuoted" || part.type === "AnsiCQuoted") return true;
    // A `~` after a letter or a digit is git's (`HEAD~1`): the shell expands it only at the start of a word.
    if (part.type === "Literal") return !/[*?[]|(^|[^\w^])~/.test(part.text.replace(/^~(?=\/)/, ""));
    return part.type === "DoubleQuoted" && part.parts.every((child) => child.type === "Literal");
  };
  const parts: WordPart[] = word.parts ?? [{ type: "Literal", value: word.value, text: word.text }];
  return parts.every(plain) ? word.value : null;
}

/** `2>&1` and `2>/dev/null` write no file; every other redirection does, or feeds one in. */
export function harmlessRedirect(redirect: Redirect): boolean {
  const target = redirect.target ? literalValue(redirect.target) : null;
  if (redirect.operator === ">&") return target !== null && /^[12]$/.test(target);
  return redirect.operator === ">" && target === "/dev/null";
}

/** The literal words of a simple command, or null when it has a prefix, a redirection to a file or an expansion. */
export function plainCommandWords(command: Command): string[] | null {
  if (!command.name || command.prefix.length > 0 || !command.redirects.every(harmlessRedirect)) return null;
  const words = [command.name, ...command.suffix].map(literalValue);
  return words.every((w): w is string => w !== null) ? words : null;
}

/**
 * The simple commands of a line made only of `&&`, `||`, `;`, newlines and `|`.
 * Null for anything else: loops, subshells, functions, background jobs, errors.
 */
export function simpleCommands(line: string): Command[] | null {
  const script = parse(line);
  if (script.errors?.length || script.commands.length === 0) return null;
  const found: Command[] = [];
  const walk = (node: Node): boolean => {
    if (node.type === "Command") { found.push(node); return true; }
    if (node.type === "Statement") return !node.background && node.redirects.every(harmlessRedirect) && walk(node.command);
    if (node.type === "AndOr") return node.commands.every(walk);
    return node.type === "Pipeline" && !node.time && node.operators.every((o) => o === "|") && node.commands.every(walk);
  };
  return script.commands.every(walk) ? found : null;
}

/** Long options are accepted by git and GNU tools in any unambiguous abbreviation: `--outp` is `--output`. */
export function usesLongOption(args: string[], names: string[]): boolean {
  return args.some((a) => {
    const name = a.split("=")[0]!;
    return name.startsWith("--") && name.length > 2 && names.some((n) => n.startsWith(name));
  });
}

const GIT_READS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "merge-base"]);
const GIT_RUNS_OR_WRITES = ["--output", "--ext-diff", "--textconv", "--exec", "--no-index"];
const BRANCH_LIST_OPTION = /^(--list|-a|-r|-v|-vv|--all|--remotes|--verbose|--(sort|format|contains|merged|no-merged)=.*)$/;

function gitReads(args: string[]): boolean {
  // Nothing but `--no-pager` may stand before the verb: `-c`, `-C`, `--git-dir` and `--exec-path` change what git runs.
  const [verb, ...rest] = args[0] === "--no-pager" ? args.slice(1) : args;
  if (verb === "branch") return rest.includes("--list") && rest.every((a) => !a.startsWith("-") || BRANCH_LIST_OPTION.test(a));
  return GIT_READS.has(verb ?? "") && !usesLongOption(rest, GIT_RUNS_OR_WRITES);
}

const PRINT_BY_LINE = /^(\d+|\$)(,(\d+|\$))?p(;(\d+|\$)(,(\d+|\$))?p)*$/;
// No backslash and no bracket: `\/` or `[/]` would move the end of the pattern, and sed would read the rest as a command.
const PRINT_BY_MATCH = /^\/[^/\\[\n]*\/(,\/[^/\\[\n]*\/)?p$/;

/** `sed -n <print> files…` and nothing else: a sed script can write files and run commands, and `-i` works after the files too. */
function onlyPrintsLines(args: string[]): boolean {
  const [quiet, script, ...files] = args;
  return quiet === "-n" && script !== undefined && (PRINT_BY_LINE.test(script) || PRINT_BY_MATCH.test(script)) && files.every((f) => !f.startsWith("-"));
}

/** A recursive grep, or an rg told to look at hidden and ignored files, opens a `.env` nobody named. */
const searchesNamedFiles = (args: string[]): boolean =>
  !args.some((a) => /^-[a-zA-Z]*[rRd]/.test(a)) && !usesLongOption(args, ["--recursive", "--dereference-recursive", "--directories"]);
const rgOnlyReads = (args: string[]): boolean =>
  !args.some((a) => /^-[a-zA-Z.]*[uz.]/.test(a))
  && !usesLongOption(args, ["--pre", "--pre-glob", "--hostname-bin", "--search-zip", "--hidden", "--unrestricted", "--no-ignore"])
  && !args.some((a) => a.startsWith("--no-ignore"));

const READERS: Record<string, (args: string[]) => boolean> = {
  git: gitReads,
  // `--web` opens a browser, and a `--jq` filter can print the environment, tokens included.
  gh: ([group, verb, ...rest]) =>
    group === "pr" && ["view", "checks", "list"].includes(verb ?? "") && !rest.some((a) => /^-[a-zA-Z]*w/.test(a) || a.startsWith("--web") || /env/i.test(a)),
  sed: onlyPrintsLines,
  grep: searchesNamedFiles,
  rg: rgOnlyReads,
  // Without a leading `+` a word sets the clock.
  date: (args) => args.every((a) => a.startsWith("+") || a === "-u" || a === "-R"),
  ls: () => true,
  cat: () => true,
  head: () => true,
  tail: () => true,
  wc: () => true,
  stat: () => true,
  pwd: () => true,
};

/** Whether the whole line is made of reads from the closed list, none of them on a secret. */
export function isReadOnlyShell(line: string): boolean {
  const commands = simpleCommands(line);
  return commands !== null && commands.every((command) => isReadOnlyCommand(plainCommandWords(command)));
}

export function isReadOnlyCommand(words: string[] | null): boolean {
  if (!words || words.some((w) => SECRET_WORD.test(w))) return false;
  const [name, ...args] = words;
  return Object.hasOwn(READERS, name!) && READERS[name!]!(args);
}
