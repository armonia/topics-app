/**
 * A PowerShell line rewritten as the `bash` line that does the same, so that the fixed refusals can read it.
 *
 * The guards parse bash: in a PowerShell line `Remove-Item -Recurse` is no rm, a backslash in a path reads as
 * an escape and `{ … }` hides what runs inside. Every command found here is written out one after the other,
 * so a `Set-Location` still counts for what follows. A value that cannot be known (a variable, a pipeline
 * input) stays unknown, and the guards refuse it where it would be a target.
 *
 * It is a net against a mistake, like the guards it feeds, not a PowerShell parser: a .NET call
 * (`[IO.Directory]::Delete(…)`) is left to the reviewer.
 */
import { isAbsolute } from "node:path";

interface PsWord {
  value: string;
  /** Holds a variable: its value is not known. */
  unknown: boolean;
  quoted: boolean;
}

interface PsCommand {
  words: PsWord[];
  /** Its input is the command before it in the pipe. */
  fed: boolean;
  /** Written after the call operator `&`: what follows is run, whatever it looks like. */
  called: boolean;
}

/** A string run as code inside a string run as code: deeper than this nobody writes by hand. */
const MAX_DEPTH = 5;
const UNKNOWN = '"$PS"';

const REMOVE = new Set(["remove-item", "ri", "rm", "rmdir", "rd", "del", "erase"]);
const CHANGE_DIR = new Set(["set-location", "sl", "chdir", "cd", "push-location", "pushd"]);
const INVOKE_EXPRESSION = new Set(["invoke-expression", "iex"]);
const POWERSHELLS = new Set(["powershell", "pwsh"]);
/** Syntax, not a command: what it runs sits in blocks and parentheses, read on their own. Bash would not parse them. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "function", "select", "in", "time", "coproc"]);
/** Parameters of Remove-Item that take a value which is not a path to remove. */
const VALUE_PARAMS = ["erroraction", "warningaction", "errorvariable", "include", "exclude", "filter", "stream"];

/** The end of a quoted string that starts at `at`: its text, and whether it reads a variable. */
function quotedString(line: string, at: number, nested: string[]): { end: number; value: string; unknown: boolean } {
  const quote = line[at]!;
  let value = "";
  let unknown = false;
  let i = at + 1;
  for (; i < line.length; i++) {
    const char = line[i]!;
    if (char === quote) {
      if (line[i + 1] !== quote) break;
      i++;
    } else if (quote === '"' && char === "`") {
      value += line[++i] ?? "";
      continue;
    } else if (quote === '"' && char === "$" && /[\w{(?]/.test(line[i + 1] ?? "")) {
      unknown = true;
      if (line[i + 1] === "(") nested.push(line.slice(i + 2, line.indexOf(")", i + 2) + 1 || undefined));
    }
    value += char;
  }
  return { end: i, value, unknown };
}

/** The simple commands of a line, script blocks and subexpressions included, each on its own. */
function psCommands(line: string): PsCommand[] {
  const commands: PsCommand[] = [];
  const nested: string[] = [];
  let words: PsWord[] = [];
  let word: PsWord | null = null;
  let fed = false;
  let called = false;
  const endWord = () => { if (word) words.push(word); word = null; };
  const endCommand = (pipe = false) => {
    endWord();
    if (words.length) commands.push({ words, fed, called });
    words = [];
    called = false;
    fed = pipe;
  };
  const add = (value: string, unknown = false, quoted = false) => {
    word ??= { value: "", unknown: false, quoted: false };
    word.value += value;
    word.unknown ||= unknown;
    word.quoted ||= quoted;
  };
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    const next = line[i + 1] ?? "";
    if (char === "`") {
      // Before a newline it continues the line, anywhere else it takes the next character as it is.
      if (next === "\r" || next === "\n") { endWord(); i += line.startsWith("\r\n", i + 1) ? 2 : 1; }
      else { add(next); i++; }
    } else if (char === "<" && next === "#") {
      const end = line.indexOf("#>", i + 2);
      i = end < 0 ? line.length : end + 1;
    } else if (char === "#" && !word) {
      const end = line.indexOf("\n", i);
      i = end < 0 ? line.length : end - 1;
    } else if (char === "@" && (next === "'" || next === '"')) {
      // A here-string is data: it ends at its quote and `@` at the start of a line.
      const end = line.indexOf(`\n${next}@`, i + 2);
      add(line.slice(i + 2, end < 0 ? line.length : end).replace(/^\r?\n/, ""), false, true);
      i = end < 0 ? line.length : end + 2;
    } else if (char === "'" || char === '"') {
      const string = quotedString(line, i, nested);
      add(string.value, string.unknown, true);
      i = string.end;
    } else if (char === "&" && next !== "&" && line[i - 1] !== ">") {
      endWord();
      called = true;
    } else if (char === "|") {
      endCommand(next !== "|");
      if (next === "|") i++;
    } else if (";\n{}()".includes(char) || char === "&") {
      // `${name}` is a variable, not a block.
      if (char === "{" && (word as PsWord | null)?.value.endsWith("$")) {
        const end = line.indexOf("}", i);
        add(line.slice(i, end < 0 ? line.length : end + 1), true);
        i = end < 0 ? line.length : end;
        continue;
      }
      endCommand();
      if (char === "&") i++;
    } else if (/\s/.test(char)) {
      endWord();
    } else if (char === ",") {
      // A list of values: each is judged as one of its own.
      endWord();
    } else {
      add(char, char === "$");
    }
  }
  endCommand();
  return [...commands, ...nested.flatMap(psCommands)];
}

const bare = (value: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`);

/** One argument as bash reads it. */
const argument = (word: PsWord): string => (word.unknown ? UNKNOWN : bare(word.value));

/** A path: forward slashes, the home written as bash knows it, globs left to expand as PowerShell does even in quotes. */
function path(word: PsWord): string {
  const home = /^(?:~|\$HOME|\$env:USERPROFILE|\$env:HOME)(?=$|[\\/])/i.exec(word.value)?.[0];
  let rest = word.value.slice(home?.length ?? 0).replaceAll("\\", "/");
  if (word.unknown && (!home || rest.includes("$"))) return UNKNOWN;
  // A drive letter is an absolute path, also where the server's own system does not read it as one.
  if (!home && /^[A-Za-z]:/.test(rest) && !isAbsolute(rest)) rest = `/${rest}`;
  const escaped = rest.split(/([*?])/).map((piece) => (piece === "*" || piece === "?" ? piece : piece && bare(piece))).join("");
  return home ? `"$HOME"${escaped}` : escaped || "''";
}

/** `-Name` or `-Name:value`, and the name in lower case. PowerShell accepts any unambiguous start of a name. */
function parameter(word: PsWord): { name: string; value: string | null } | null {
  const match = word.quoted ? null : /^-([A-Za-z]+)(?::(.*))?$/.exec(word.value);
  return match ? { name: match[1]!.toLowerCase(), value: match[2] ?? null } : null;
}

/** Remove-Item and its aliases, as the rm it amounts to. */
function removal(args: PsWord[], fed: boolean): string {
  let recurse = false;
  let force = false;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const option = parameter(args[i]!);
    if (!option) { targets.push(path(args[i]!)); continue; }
    const on = option.value?.toLowerCase() !== "$false";
    // `-rf` is the flags of the native rm, which `rm` is where PowerShell runs outside Windows.
    if (/^[rfdiv]+$/.test(option.name)) { recurse ||= option.name.includes("r"); force ||= option.name.includes("f"); }
    else if ("recurse".startsWith(option.name)) recurse ||= on;
    else if ("force".startsWith(option.name)) force ||= on;
    else if ("whatif".startsWith(option.name) && on) return "";
    else if (VALUE_PARAMS.some((full) => full.startsWith(option.name)) && option.value === null) i++;
    else if (option.value && ("path".startsWith(option.name) || "literalpath".startsWith(option.name))) targets.push(path({ ...args[i]!, value: option.value }));
  }
  const flags = `${recurse ? "r" : ""}${force ? "f" : ""}`;
  // Piped in, the targets are whatever the command before lists.
  if (fed && flags && targets.length === 0) targets.push(UNKNOWN);
  return ["rm", ...(flags ? [`-${flags}`] : []), ...targets].join(" ");
}

/** The code a command runs from a string, or null. */
function codeArgument(name: string, args: PsWord[]): string | null {
  const text = (words: PsWord[]) => words.map((word) => word.value).join(" ");
  if (INVOKE_EXPRESSION.has(name)) return text(args.filter((word) => !parameter(word)));
  if (name === "cmd") {
    const at = args.findIndex((word) => /^\/[ck]$/i.test(word.value));
    return at < 0 ? null : text(args.slice(at + 1));
  }
  if (!POWERSHELLS.has(name)) return null;
  for (let i = 0; i < args.length; i++) {
    const option = parameter(args[i]!);
    if (!option) continue;
    if ("command".startsWith(option.name)) return text(args.slice(i + 1));
    if (option.name === "ec" || "encodedcommand".startsWith(option.name)) {
      return Buffer.from(args[i + 1]?.value ?? "", "base64").toString("utf16le");
    }
  }
  return null;
}

/** The bash lines of one command. */
function translate({ words, fed, called }: PsCommand, depth: number): string[] {
  // `$out = git push`: the command is what follows the assignment.
  let start = 0;
  while (words[start]?.unknown && !words[start]!.quoted && /^[+\-*/]?=$/.test(words[start + 1]?.value ?? "")) start += 2;
  const [head, ...args] = words.slice(start);
  if (!head) return [];
  // A variable first is an expression; after `&` it is a program nobody can name.
  if (head.unknown) return called ? [[UNKNOWN, ...args.map(argument)].join(" ")] : [];
  // `C:\tools\git.exe` is git.
  const name = head.value.replaceAll("\\", "/").split("/").pop()!.toLowerCase().replace(/\.exe$/, "");
  const code = depth < MAX_DEPTH ? codeArgument(name, args) : null;
  if (code !== null) return translateAll(code, depth + 1);
  if (REMOVE.has(name)) return [removal(args, fed)];
  if (CHANGE_DIR.has(name)) {
    const target = args.find((word) => !parameter(word));
    return [target ? `cd ${path(target)}` : "cd"];
  }
  if (KEYWORDS.has(name)) return [];
  return [[bare(name), ...args.map(argument)].join(" ")];
}

function translateAll(line: string, depth: number): string[] {
  return psCommands(line).flatMap((command) => translate(command, depth)).filter(Boolean);
}

/** The whole PowerShell line as one bash script. */
export function powershellAsShell(line: string): string {
  return translateAll(line, 0).join("\n");
}
