/**
 * The rm guard's reading of a word: the value the shell gives it, and the state
 * of the command at the point where it is read.
 */

import { isAbsolute } from "path";
import { homedir } from "os";
import type { Word, WordPart } from "unbash";
import type { Move } from "./moved-paths";
import type { TurnScope } from "./permissions";
import type { Feed } from "./rm-guard-stdin";

/** Variables a target may start with, resolved from the environment the agent's shell inherits. */
const RESOLVED_VARIABLES = new Set(["HOME", "TMPDIR", "TMP"]);
export type ShellState = {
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
  /** `ln -s` and `mv` seen so far in this command: shared by every copy of the state. */
  moves: Move[];
  /** Set to read what the command creates (`mkdir`, `git worktree add`) instead of judging it. */
  made?: string[];
};

export function envValue(name: string, state: ShellState): string | null {
  if (state.envTainted || !RESOLVED_VARIABLES.has(name)) return null;
  const value = name === "HOME" ? process.env.HOME ?? homedir() : process.env[name];
  return value && isAbsolute(value) ? value : null;
}

/** Whether the command as a whole mentions rm: then code the guard cannot read is refused. */
export function mentionsRm(state: ShellState): boolean {
  return /\brm\b/.test(state.root);
}

export function plainParameter(part: WordPart): string | null {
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
export function literalWord(word: Word, state: ShellState): string | null {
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
export function wordValues(word: Word, state: ShellState, braces: boolean): string[] | null {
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
 * `dir/pre*` for a word whose name is only partly known (`/tmp/b-$ID`, `src/*`),
 * or null when not even the folder it starts in can be read.
 */
export function partialWord(word: Word, state: ShellState): string | null {
  const parts: WordPart[] = word.parts ?? [{ type: "Literal", value: word.value, text: word.text }];
  const pieces = parts.flatMap((part): WordPart[] => (part.type === "DoubleQuoted" ? part.parts : [part]));
  let known = "";
  let read = 0;
  for (const piece of pieces) {
    const value = piece.type === "Literal" && /[*?[]/.test(piece.value) ? null : literalPart(piece, known === "", state);
    if (value !== null) { known += value; read++; continue; }
    // A glob still says where it starts; an expansion with nothing before it can be anything.
    if (piece.type === "Literal" && !piece.value.startsWith("~")) known += piece.value.slice(0, piece.value.search(/[*?[]/));
    else if (known === "") return null;
    break;
  }
  // A `..` folder written after the unknown part can climb anywhere; `$A..$B` or one inside `$(…)` climbs nothing.
  const rest = pieces.slice(read).map((piece) => ("value" in piece ? String(piece.value) : "_")).join("");
  if (rest.split("/").includes("..")) return null;
  const slash = known.lastIndexOf("/");
  const folder = slash < 0 ? "." : known.slice(0, slash) || "/";
  return `${folder === "/" ? "" : folder}/${known.slice(slash + 1)}*`;
}
