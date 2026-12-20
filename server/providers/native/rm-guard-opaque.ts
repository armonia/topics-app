/**
 * Pieces of the rm guard that deal with words it cannot read: an opaque command
 * word (`$(…) -rf /etc`, `$X -rf /etc`), and code handed over as a string that is
 * not all literal (`eval "$X -rf /etc"`, an ssh remote command).
 * Pure helpers: the parent file passes in how a word is resolved.
 */

import { isAbsolute, relative, resolve } from "path";
import type { Script, Word, WordPart } from "unbash";

/** Stands for every expansion the guard cannot resolve when a word is rebuilt as shell code. */
const OPAQUE_VARIABLE = "$__opaque__";

/** The scripts held by `$(…)`, backticks and `<(…)` inside these parts, collected into `found`. */
export function nestedScripts(parts: WordPart[] | undefined, found: Script[]): void {
  for (const part of parts ?? []) {
    if (part.type === "CommandExpansion" || part.type === "ProcessSubstitution") {
      if (part.script) found.push(part.script);
    } else if (part.type === "DoubleQuoted" || part.type === "LocaleString" || part.type === "BraceExpansion" || part.type === "ExtendedGlob") {
      nestedScripts(part.parts, found);
    } else if (part.type === "ParameterExpansion" && part.operand) {
      nestedScripts(part.operand.parts, found);
    }
  }
}

/**
 * Parts that can hold code `nestedScripts` does not reach: arithmetic, array
 * indexes, `${x/…}`, `${x:…}`. Inert parts (literals, quotes, plain `$x`) and
 * the ones it walks are not.
 */
export function opaqueParts(parts: WordPart[] | undefined): boolean {
  return (parts ?? []).some((part) => {
    if (part.type === "ArithmeticExpansion") return true;
    if (part.type === "ParameterExpansion") return part.index !== undefined || !!part.slice || !!part.replace || opaqueParts(part.operand?.parts);
    if (part.type === "DoubleQuoted" || part.type === "LocaleString" || part.type === "BraceExpansion" || part.type === "ExtendedGlob") return opaqueParts(part.parts);
    return false;
  });
}

function skeletonOf(parts: WordPart[]): string {
  return parts
    .map((part) => {
      if (part.type === "Literal" || part.type === "SingleQuoted" || part.type === "AnsiCQuoted") return part.value;
      if (part.type === "DoubleQuoted") return skeletonOf(part.parts);
      return OPAQUE_VARIABLE;
    })
    .join("");
}

/** The word as the shell code it would hand over, every expansion replaced by one opaque variable. */
export function wordSkeleton(word: Word): string {
  return skeletonOf(word.parts ?? [{ type: "Literal", value: word.value, text: word.text }]);
}

/** ssh options that take a value as the next word. */
const SSH_VALUE_OPTIONS = new Set("BbcDEeFIiJLlmOopQRSWw".split(""));

/** The words ssh hands to the remote shell: what follows the host, once its options are skipped. */
export function sshRemoteWords(args: Word[], literal: (word: Word) => string | null): Word[] {
  for (let i = 0; i < args.length; i++) {
    const value = literal(args[i]!);
    if (value === "--") return args.slice(i + 2);
    if (value === null || !value.startsWith("-") || value === "-") return args.slice(i + 1);
    const cluster = value.slice(1);
    const at = [...cluster].findIndex((c) => SSH_VALUE_OPTIONS.has(c));
    if (at >= 0 && at === cluster.length - 1) i++; // `-i key`: the value is the next word
  }
  return [];
}

/**
 * Whether the arguments of a command nobody can name look destructive: a
 * recursive or forced option (`-rf`, `--force`), or a literal target that is
 * neither under the working folder nor allowed to be removed. Words that are
 * not literal are no evidence either way.
 */
export function looksDestructive(
  args: Word[],
  literal: (word: Word) => string | null,
  allowed: (target: string) => boolean,
  cwd: string | null,
): boolean {
  let optionsOver = false;
  for (const word of args) {
    const value = literal(word);
    if (value === null || value === "") continue;
    if (!optionsOver && value === "--") { optionsOver = true; continue; }
    if (!optionsOver && value.startsWith("-")) {
      if (/^-[a-zA-Z]*[rRf]/.test(value) || /^--(rec|for)/.test(value)) return true;
      continue;
    }
    if (allowed(value)) continue;
    const abs = isAbsolute(value) ? resolve(value) : cwd ? resolve(cwd, value) : null;
    if (abs === null) { if (value.split("/").includes("..")) return true; continue; }
    const rel = cwd ? relative(resolve(cwd), abs) : null;
    if (rel === null || rel.startsWith("..") || isAbsolute(rel)) return true;
  }
  return false;
}
