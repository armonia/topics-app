/**
 * A shell line as the permission reviewer reads it: the simple commands of a
 * plain chain, with every word literal. Parsed as the shell would (`unbash`);
 * whatever does not fit is null, and the caller treats null as «not known».
 */
import { parse, type Command, type Node, type Redirect, type Word, type WordPart } from "unbash";

/** The text of a word with nothing to expand in it, or null. A leading `~/` stays as written. */
function literalValue(word: Word): string | null {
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
function harmlessRedirect(redirect: Redirect): boolean {
  const target = redirect.target ? literalValue(redirect.target) : null;
  if (redirect.operator === ">&") return target !== null && /^[12]$/.test(target);
  return redirect.operator === ">" && target === "/dev/null";
}

/** The literal words of a simple command, or null when it has a prefix, a redirection to a file or an expansion. */
function literalWords(command: Command): string[] | null {
  if (!command.name || command.prefix.length > 0 || !command.redirects.every(harmlessRedirect)) return null;
  const words = [command.name, ...command.suffix].map(literalValue);
  return words.every((w): w is string => w !== null) ? words : null;
}

export interface LineCommand {
  words: string[];
  /** Part of a pipe: it runs in a shell of its own. */
  piped: boolean;
  /** Its input is the command before it in the pipe. */
  fed: boolean;
}

/**
 * The commands of a line made only of `&&`, `||`, `;`, newlines and `|`. Null for
 * anything else: loops, subshells, functions, background jobs, errors, and any
 * word that is not literal.
 */
export function lineCommands(line: string): LineCommand[] | null {
  const script = parse(line);
  if (script.errors?.length || script.commands.length === 0) return null;
  const found: LineCommand[] = [];
  const walk = (node: Node, piped = false, fed = false): boolean => {
    if (node.type === "Command") {
      const words = literalWords(node);
      return words !== null && found.push({ words, piped, fed }) > 0;
    }
    if (node.type === "Statement") return !node.background && node.redirects.every(harmlessRedirect) && walk(node.command, piped, fed);
    if (node.type === "AndOr") return node.commands.every((child) => walk(child));
    return node.type === "Pipeline" && !node.time && node.operators.every((o) => o === "|") && node.commands.every((child, i) => walk(child, node.commands.length > 1, i > 0));
  };
  return script.commands.every((statement) => walk(statement)) ? found : null;
}

/** git accepts a long option in any unambiguous abbreviation: `--exe` is `--exec`. */
export function usesLongOption(args: string[], names: string[]): boolean {
  return args.some((a) => {
    const name = a.split("=")[0]!;
    return name.startsWith("--") && name.length > 2 && names.some((n) => n.startsWith(name));
  });
}
