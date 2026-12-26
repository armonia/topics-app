/**
 * A shell line must not name Topics' protected folder: by its path, with a `..`,
 * from inside a `cd`, or through a link with another name. Applied at every level,
 * like the kill guard, and to every shell an agent has (`fixedRefusal`).
 *
 * Like the other guards it reads the words of the line and is not a shell parser:
 * it stops what a command does by mistake or by habit. A word is judged by where it
 * leads on this disk, so a commit message or a pattern with the name in it passes.
 *
 * Twin: `native/turn-host/src/folder_guard.rs`, held to the same answers by
 * `turn-host-guards-contract.test.ts`.
 */
import { isAbsolute } from "node:path";
import { homeDir } from "../../lib/broad-cwd";
import { TOPICS_SECRET_FOLDER } from "../../lib/topics-secret-path";
import { reachesTopicsFolder } from "./search-root";

export const REASON_FOLDER =
  "Comando bloccato: nomina una cartella protetta di Topics, che gli agenti non aprono. " +
  `Per lasciarla fuori da una ricerca aggiungi --exclude-dir=${TOPICS_SECRET_FOLDER}.`;

/** Options whose value is a pattern to leave out or to compare, not a path to open. */
const PATTERN_OPTION = /^(--(exclude|ignore)[\w-]*|--i?glob|-g|-i?path|-i?name|-i?wholename)$/;
const MAX_DEPTH = 3;

const joinRaw = (dir: string, path: string): string => (isAbsolute(path) ? path : `${dir}/${path}`);
const expandHome = (path: string): string => path.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, () => homeDir());

/** `.topics-*` and `.{a,b}` open the folder as well as its name does. */
const literal = (path: string): string =>
  path.split("/").map((part) => (part.startsWith(".") && /[*?[{]/.test(part) && new Bun.Glob(part).match(TOPICS_SECRET_FOLDER) ? TOPICS_SECRET_FOLDER : part)).join("/");

/** A heredoc's body is data for another program: its lines are not commands. */
function withoutHeredocs(command: string): string {
  const kept: string[] = [];
  let end: string | null = null;
  for (const line of command.split("\n")) {
    if (end !== null) {
      if (line.trim() === end) end = null;
      continue;
    }
    kept.push(line);
    const opener = line.includes("<<<") ? null : /<<-?\s*['"\\]?([\w.-]+)/.exec(line);
    if (opener) end = opener[1]!;
  }
  return kept.join("\n");
}

function namesFolder(command: string, dirs: string[], depth: number): boolean {
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    const words = (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/["']/g, ""));
    for (const [i, word] of words.entries()) {
      const before = words[i - 1] ?? "";
      if (depth < MAX_DEPTH && /\s/.test(word) && (/\$\(|`/.test(word) || /^-\w*c$/.test(before) || before === "eval")) {
        if (namesFolder(word, dirs, depth + 1)) return true;
        continue;
      }
      if (PATTERN_OPTION.test(before) || PATTERN_OPTION.test(word.split("=")[0]!)) continue;
      // The word, its parts (`--file=x`, `$(cat x)`, `<x`, `x:/y`) and an option with its value attached (`-fx`).
      const parts = new Set([word, word.replace(/^-\w(?=[~/.$])/, ""), ...word.split(/[=()<>`@:,]/)]);
      for (const part of parts) {
        const path = literal(expandHome(part));
        if (path && dirs.some((dir) => reachesTopicsFolder(joinRaw(dir, path)))) return true;
      }
      // Every folder the line has been in stays one a later word may start from: a subshell comes back.
      if (before.replace(/^[({]+/, "") === "cd") dirs.push(joinRaw(dirs[dirs.length - 1]!, expandHome(word.replace(/[)}]+$/, ""))));
    }
  }
  return false;
}

/** Why this line must not run in `cwd`, or null. */
export function folderGuardReason(command: string, cwd: string): string | null {
  return reachesTopicsFolder(cwd) || namesFolder(withoutHeredocs(command), [cwd], 0) ? REASON_FOLDER : null;
}
