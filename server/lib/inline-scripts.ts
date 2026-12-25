/**
 * The scripts a command carries inline (`sh -c`, `env -S`, `node -e`, `osascript -e`), so that the fixed
 * refusals read what will really run. It over-reads on purpose: an extra argument judged costs nothing.
 */
import { basename } from "node:path";
import { parse } from "unbash";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);
const CODE_RUNNERS = new Set(["node", "bun", "osascript"]);
/** `-c`, also bundled with other letters (`-lc`). */
const SHELL_SCRIPT_FLAG = /^-[A-Za-z]*c[A-Za-z]*$/;
const CODE_FLAG = /^(-e|-p|-pe|--eval|--print)$/;
const MAX_DEPTH = 5;

/** The argv of every simple command of a line, wherever it sits; words keep their unquoted value. */
function commandsOf(line: string): string[][] {
  const found: string[][] = [];
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const { type, name, suffix } = node as { type?: string; name?: { value: string }; suffix?: { value: string }[] };
    if (type === "Command" && name) found.push([name, ...(suffix ?? [])].map((word) => word.value));
    for (const child of Object.values(node)) walk(child);
  };
  try { walk(parse(line)); } catch { /* an unreadable line is still judged whole by the caller */ }
  return found;
}

/** The string literals of a piece of JavaScript or AppleScript, one by one and as one line. */
function literalsOf(code: string): string[] {
  const found = [...code.matchAll(/(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g)].map((m) => m[2]!.replace(/\\(["'`\\])/g, "$1"));
  return found.length > 1 ? [...found, found.join(" ")] : found;
}

/** The lines given inline to the programs named in an argv, not yet expanded. */
function directScripts(argv: readonly string[]): string[] {
  const lines: string[] = [];
  argv.forEach((arg, at) => {
    const program = basename(arg);
    const rest = argv.slice(at + 1);
    if (SHELLS.has(program)) {
      const flag = rest.findIndex((a) => SHELL_SCRIPT_FLAG.test(a));
      // Options may sit between the flag and the script, some with a value of their own.
      if (flag >= 0) lines.push(...rest.slice(flag + 1).filter((a) => !/^[-+]/.test(a)));
    } else if (program === "env") {
      rest.forEach((a, i) => {
        const split = /^(?:-[0iv]*S|--split-string=?)(.*)$/s.exec(a);
        if (!split) return;
        const tail = split[1] ? rest.slice(i + 1) : rest.slice(i + 2);
        lines.push([split[1] || (rest[i + 1] ?? ""), ...tail].join(" "));
      });
    } else if (CODE_RUNNERS.has(program)) {
      rest.forEach((a, i) => {
        if (CODE_FLAG.test(a)) lines.push(...literalsOf(rest[i + 1] ?? ""));
        else if (/^--(eval|print)=/.test(a)) lines.push(...literalsOf(a.slice(a.indexOf("=") + 1)));
      });
    }
  });
  return lines;
}

const bare = (word: string): string => (/^[A-Za-z0-9_@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** A command read back with only the quotes it needs, so that a quoted option is read as the option it is. */
export const plainLine = (words: readonly string[]): string => words.map(bare).join(" ");

/** Every inline script of an argv, also the ones carried by another inline script. */
export function inlineScripts(argv: readonly string[], depth = 0): string[] {
  if (depth >= MAX_DEPTH) return [];
  return directScripts(argv).flatMap((line) => [line, ...commandsOf(line).flatMap((words) => [plainLine(words), ...inlineScripts(words, depth + 1)])]);
}

/** A command line and every script it carries inline. */
export function linesToJudge(line: string): string[] {
  return [line, ...commandsOf(line).flatMap((words) => [plainLine(words), ...inlineScripts(words)])];
}
