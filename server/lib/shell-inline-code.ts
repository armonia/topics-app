/**
 * The code a line hands to a shell as text (`bash -c -- 'git switch x'`, `eval '…'`), read as part of the line.
 *
 * The guards on the server's checkout and on kills read a line word by word, so a command inside those quotes
 * was one word to them. Each such word is put on lines of its own where it stands: what ran before it (a `cd`)
 * still counts, and every guard reads the code as it reads a plain command.
 */
import { basename } from "node:path";
import { parse, type Command, type Word } from "unbash";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** A shell inside a shell inside a shell: deeper than this nobody writes by hand. */
const MAX_DEPTH = 5;

/** The word that is code after a shell's name, past its options (`-e -o pipefail -c --`), or null when it runs a file. */
function inlineCodeIndex(args: readonly string[]): number | null {
  let inline = false;
  let at = 0;
  for (; at < args.length; at++) {
    const word = args[at]!;
    if (word === "--" || word === "-") { at++; break; }
    if (!/^[-+]./.test(word)) break;
    if (word.startsWith("--")) {
      if (word === "--rcfile" || word === "--init-file") at++;
      continue;
    }
    if (/^-[a-zA-Z]*c/.test(word)) inline = true;
    if (/[oO]$/.test(word)) at++;
  }
  return inline && at < args.length ? at : null;
}

/** Every simple command of a parsed line, those inside `$(…)`, subshells and loops included. */
function commandsIn(node: unknown, found: Command[]): Command[] {
  if (Array.isArray(node)) { for (const child of node) commandsIn(child, found); return found; }
  if (!node || typeof node !== "object") return found;
  if ((node as { type?: unknown }).type === "Command") found.push(node as Command);
  // `parts` and `script` are read by name: the parser computes them when asked.
  const { parts, script } = node as { parts?: unknown; script?: unknown };
  for (const child of [...Object.entries(node).filter(([key]) => key !== "parts" && key !== "script").map(([, value]) => value), parts, script]) commandsIn(child, found);
  return found;
}

function codeWords(command: Command): Word[] {
  const words = [command.name, ...command.suffix].filter((word): word is Word => !!word);
  // Also behind `env`, `sudo`, `xargs`: the first word that is a shell.
  const at = words.findIndex((word) => SHELLS.has(basename(word.value)) || word.value === "eval");
  if (at === -1) return [];
  const args = words.slice(at + 1);
  const code = words[at]!.value === "eval" ? args : args.slice(inlineCodeIndex(args.map((word) => word.value)) ?? args.length).slice(0, 1);
  // A bare word holds one name and no arguments: written out it would only match itself all over the line.
  return code.filter((word) => word.text !== word.value);
}

/** The line with that code written out, or the line itself when it holds none. */
export function withInlineCode(line: string): string {
  let read = line;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const words = commandsIn(parse(read), []).flatMap(codeWords);
    if (words.length === 0) return read;
    for (const word of words) read = read.split(word.text).join(`\n${word.value}\n`);
  }
  return read;
}
