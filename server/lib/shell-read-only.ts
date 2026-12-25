/**
 * Shell lines the permission reviewer lets through without asking the model:
 * pure reads, from a CLOSED list of commands, each with its CLOSED list of
 * options. Anything this file does not recognise goes to the model, so a missing
 * case costs a few seconds, never a permission.
 *
 * - Every word is literal (`shell-line.ts`): no variable, substitution, glob.
 * - Every path really lies in the agent's folder or in /tmp, and is no secret
 *   (`read-paths.ts`). A search names the files it opens.
 * - The shell keeps its folder from one call to the next, and nobody tells us
 *   which it is. So a relative path, and any command that reads the current
 *   folder (git, gh, ls), counts only after `cd <the agent's folder>`, written
 *   in full as the first command of the line. No other `cd` is known.
 *
 * Tests and checks are not here: they run code.
 */
import { isAbsolute, resolve } from "node:path";
import { lineCommands } from "./shell-line";
import { namesSecret } from "../../shared/secret-names";
import { below, opensOwnPath, realPath } from "./read-paths";

interface Place {
  /** The agent's folder, as the server knows it. */
  folder: string | null;
  /** The shell is known to be in it. */
  located: boolean;
  /** The command reads what the one before it in the pipe writes. */
  fed: boolean;
}

interface Reader {
  /** The options that may be written, each word on its own. */
  option?: RegExp;
  /** Options whose value is the next word. */
  valued?: Record<string, RegExp>;
  operands: (operands: string[], place: Place) => boolean;
}

/** The operands left once every option is on the reader's list, or null. */
function operandsOf(args: string[], { option, valued = {} }: Reader): string[] | null {
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === "--") return [...operands, ...args.slice(i + 1)];
    if (!word.startsWith("-")) operands.push(word);
    else if (Object.hasOwn(valued, word)) {
      if (!valued[word]!.test(args[++i] ?? "")) return null;
    } else if (!option?.test(word)) return null;
  }
  return operands;
}

function opens(word: string, { folder, located }: Place, onlyFiles = true): boolean {
  if (/[*?[]/.test(word) || !(isAbsolute(word) || (located && folder))) return false;
  return opensOwnPath(resolve(folder ?? "/", word), folder, onlyFiles);
}
/** Named files, or the pipe when there is none. */
const files = (operands: string[], place: Place): boolean => (operands.length === 0 ? place.fed : operands.every((o) => opens(o, place)));
const search = ([pattern, ...named]: string[], place: Place): boolean => pattern !== undefined && files(named, place);

const COUNT = /^\d+$/;
const PRINT_BY_LINE = /^(\d+|\$)(,(\d+|\$))?p(;(\d+|\$)(,(\d+|\$))?p)*$/;
// No backslash and no bracket: `\/` or `[/]` would move the end of the pattern, and sed would read the rest as a command.
const PRINT_BY_MATCH = /^\/[^/\\[\n]*\/(,\/[^/\\[\n]*\/)?p$/;

/** Revisions and paths of the repository the agent's folder belongs to: nothing outside it, no secret, no pathspec magic. */
function inRepository(operands: string[], { folder }: Place): boolean {
  const root = folder && realPath(folder);
  return !!root && operands.every((operand) => !/^:|[*?[]/.test(operand) && operand.split(":").every((piece) => {
    const path = resolve(root, piece);
    return !namesSecret(below(path, root) ?? piece) && below(path, root) !== null && below(realPath(path) ?? path, root) !== null;
  }));
}

// `%G…`, also with a modifier (`%+GK`), runs the configured gpg program.
const FORMAT = String.raw`--(format|pretty)=(?!.*%[-+ ]?G).*`;
const DIFF = String.raw`--stat|--shortstat|--numstat|--name-only|--name-status|--summary|--check|--no-color|--no-ext-diff|--no-textconv|--diff-filter=[A-Za-z]+|-U\d+|--unified=\d+|-w|-b|-M`;
const words = (list: string): RegExp => new RegExp(`^(${list})$`);
const GIT: Record<string, Reader> = {
  status: { option: words(String.raw`-s|-b|-sb|--short|--branch|--porcelain(=v[12])?|-uno|-unormal|-uall|--untracked-files=(no|normal|all)`), operands: inRepository },
  diff: { option: words(`${DIFF}|--cached|--staged|--quiet|--exit-code`), operands: inRepository },
  // Without `-p` and `--all`: together they print every file the repository ever held.
  log: { option: words(String.raw`${FORMAT}|--oneline|-\d+|-n\d+|--stat|--shortstat|--numstat|--name-only|--name-status|--no-merges|--merges|--first-parent|--graph|--decorate|--no-decorate|--reverse|--abbrev-commit|--(since|until|author|grep|date)=.*|--no-color`), valued: { "-n": COUNT }, operands: inRepository },
  show: { option: words(`${FORMAT}|${DIFF}|--oneline|-s|--no-patch`), operands: inRepository },
  "rev-parse": { option: words(String.raw`--short(=\d+)?|--abbrev-ref|--symbolic-full-name|--show-toplevel|--verify|-q|--quiet|--git-dir|--git-common-dir`), operands: inRepository },
  "ls-files": { option: words("-c|-m|-d|-o|-s|--cached|--modified|--deleted|--others|--stage|--exclude-standard|--error-unmatch"), operands: inRepository },
  "merge-base": { option: words("--is-ancestor|--all|--fork-point"), operands: inRepository },
  // The operands of `--list` are patterns on branch names: they open nothing.
  branch: { option: words(`--list|-a|-r|-v|-vv|--all|--remotes|--verbose|--(sort|contains|merged|no-merged)=.*|${FORMAT}`), operands: () => true },
};

const SEARCH_CONTEXT = { "-A": COUNT, "-B": COUNT, "-C": COUNT, "-m": COUNT };
/** A `--jq` filter can print the environment, tokens included. */
const JQ = /^(?!.*env)/is;
const GH_VALUES = { "--json": /^[\w,]+$/, "--jq": JQ, "-q": JQ, "--state": /^\w+$/, "--limit": COUNT, "-L": COUNT, "--head": /^[\w./-]+$/, "--base": /^[\w./-]+$/, "--author": /^@?[\w-]+$/ };

const READERS: Record<string, Reader> = {
  cat: { option: /^-[nbsevt]+$/, operands: files },
  head: { option: /^-(\d+|[nc]\d+|q|v)$/, valued: { "-n": COUNT, "-c": COUNT }, operands: files },
  tail: { option: /^-(\d+|[nc][+-]?\d+|q|v)$/, valued: { "-n": /^[+-]?\d+$/, "-c": /^[+-]?\d+$/ }, operands: files },
  wc: { option: /^-[lwcm]+$/, operands: files },
  grep: { option: /^-([nicvwxoHhslqEF]+|[ABCm]\d+)$/, valued: SEARCH_CONTEXT, operands: search },
  rg: { option: /^-([nNicvwxoHIlqFS]+|[ABCm]\d+)$/, valued: SEARCH_CONTEXT, operands: search },
  ls: { option: /^-[aAlhtrS1dFpis]+$/, operands: (o, place) => (o.length === 0 ? place.located : o.every((word) => opens(word, place, false))) },
  stat: { option: /^-[xsL]+$/, valued: { "-f": /^[%\w :.-]+$/, "-c": /^[%\w :.-]+$/ }, operands: (o, place) => o.length > 0 && o.every((word) => opens(word, place, false)) },
  // `-n` first and one print script: any other sed script can write files and run commands.
  sed: { operands: ([script, ...named], place) => (PRINT_BY_LINE.test(script ?? "") || PRINT_BY_MATCH.test(script ?? "")) && files(named, place) },
  pwd: { operands: (o) => o.length === 0 },
  // Without a leading `+` a word sets the clock.
  date: { option: /^-[uR]$/, operands: (o) => o.every((word) => word.startsWith("+")) },
};

function readerFor([name, ...args]: string[], located: boolean): { reader: Reader; args: string[] } | null {
  if (name === "git") {
    // Nothing but `--no-pager` may stand before the verb: `-c`, `-C` and `--git-dir` change what git runs.
    const [verb, ...rest] = args[0] === "--no-pager" ? args.slice(1) : args;
    if (!located || !Object.hasOwn(GIT, verb ?? "") || (verb === "branch" && !rest.includes("--list"))) return null;
    return { reader: GIT[verb!]!, args: rest };
  }
  if (name === "gh") {
    if (!located || args[0] !== "pr" || !["view", "checks", "list"].includes(args[1] ?? "")) return null;
    return { reader: { valued: GH_VALUES, operands: (o) => o.every((word) => /^[\w./-]+$/.test(word)) }, args: args.slice(2) };
  }
  if (name === "sed") return args[0] === "-n" ? { reader: READERS.sed!, args: args.slice(1) } : null;
  return Object.hasOwn(READERS, name ?? "") ? { reader: READERS[name!]!, args } : null;
}

export function isReadOnlyCommand(command: string[], place: Place): boolean {
  const found = readerFor(command, place.located);
  const operands = found && operandsOf(found.args, found.reader);
  return !!operands && found.reader.operands(operands, place);
}

/** `cd <the agent's folder>`: the path the server knows, or the real one, and no other. */
function entersOwnFolder(command: string[], folder: string): boolean {
  const real = realPath(folder);
  const plain = (path: string): string => path.replace(/(?<=.)\/+$/, "");
  const target = plain(command[1] ?? "");
  return command[0] === "cd" && command.length === 2 && real !== null && (target === plain(folder) || target === real) && realPath(target) === real;
}

/**
 * Whether the whole line is made of reads from the closed list, on paths the agent may open.
 * `startsThere`: a new shell, known to start in the agent's folder. Without it the line must say so with a `cd`.
 */
export function isReadOnlyShell(line: string, agentFolder?: string | null, startsThere = false): boolean {
  const commands = lineCommands(line);
  if (!commands) return false;
  const folder = agentFolder && isAbsolute(agentFolder) ? agentFolder : null;
  // In a pipe a `cd` moves a shell of its own, and further on in the line it may not run at all.
  const enters = folder !== null && !commands[0]!.piped && entersOwnFolder(commands[0]!.words, folder);
  const located = enters || (startsThere && folder !== null);
  return commands.slice(enters ? 1 : 0).every(({ words: command, fed }) => isReadOnlyCommand(command, { folder, located, fed }));
}
