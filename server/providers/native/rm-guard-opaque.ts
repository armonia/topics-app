/**
 * Pieces of the rm guard that deal with words it cannot read: an opaque command
 * word (`$(…) -rf /etc`, `$X -rf /etc`), and code handed over as a string that is
 * not all literal (`eval "$X -rf /etc"`, an ssh remote command).
 * Pure helpers: the parent file passes in how a word is resolved.
 */

import { isAbsolute, relative, resolve } from "path";
import type { ArithmeticExpression, ParameterExpansionPart, Script, TestExpression, Word, WordPart } from "unbash";

/** Stands for every expansion the guard cannot resolve when a word is rebuilt as shell code. */
const OPAQUE_VARIABLE = "$__opaque__";

/**
 * The parts an arithmetic expression expands, in source order: each `$(…)` atom
 * and the parts of each word (backticks, `${…}`, quotes, nested `$((…))`).
 * Iterative: `1+1+…` builds a tree as deep as it is long.
 */
export function arithmeticParts(expression: ArithmeticExpression | undefined): WordPart[] {
  const out: WordPart[] = [];
  const stack: ArithmeticExpression[] = expression ? [expression] : [];
  while (stack.length) {
    const e = stack.pop()!;
    if (e.type === "ArithmeticCommandExpansion") out.push({ type: "CommandExpansion", text: e.text, script: e.script, inner: e.inner });
    else if (e.type === "ArithmeticWord") out.push(...(e.parts ?? []));
    else if (e.type === "ArithmeticBinary") stack.push(e.right, e.left);
    else if (e.type === "ArithmeticUnary") stack.push(e.operand);
    else if (e.type === "ArithmeticTernary") stack.push(e.alternate, e.consequent, e.test);
    else stack.push(e.expression);
  }
  return out;
}

/** An arithmetic expression outside a word (`(( … ))`, `for (( … ))`) as the word `$(( … ))` it reads like. */
export function arithmeticWord(expression: ArithmeticExpression | undefined, text: string): Word {
  return { text, value: text, pos: 0, end: 0, parts: [{ type: "ArithmeticExpansion", text, expression }] };
}

/** The words of a `[[ … ]]` test, in source order. Iterative: `a && b && …` nests as deep as it is long. */
export function testWords(expression: TestExpression): Word[] {
  const out: Word[] = [];
  const stack: TestExpression[] = [expression];
  while (stack.length) {
    const e = stack.pop()!;
    if (e.type === "TestUnary") out.push(e.operand);
    else if (e.type === "TestBinary") out.push(e.left, e.right);
    else if (e.type === "TestLogical") stack.push(e.right, e.left);
    else if (e.type === "TestNot") stack.push(e.operand);
    else stack.push(e.expression);
  }
  return out;
}

/** `x=(…)` or `x+=(…)` written plainly: a word that assigns an array. */
export function assignsArray(text: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=\(/.test(text) && text.endsWith(")");
}

/** The words of a parameter expansion that bash expands as arithmetic or as a pattern: index, slice, replacement. */
function parameterInnerParts(part: ParameterExpansionPart): WordPart[] {
  return [
    ...(part.indexParts ?? []),
    ...(part.slice?.offset.parts ?? []),
    ...(part.slice?.length?.parts ?? []),
    ...(part.replace?.pattern.parts ?? []),
    ...(part.replace?.replacement.parts ?? []),
  ];
}

/** The scripts held by `$(…)`, backticks and `<(…)` inside these parts, arithmetic included, collected into `found`. */
export function nestedScripts(parts: WordPart[] | undefined, found: Script[]): void {
  for (const part of parts ?? []) {
    if (part.type === "CommandExpansion" || part.type === "ProcessSubstitution") {
      if (part.script) found.push(part.script);
    } else if (part.type === "DoubleQuoted" || part.type === "LocaleString" || part.type === "BraceExpansion" || part.type === "ExtendedGlob") {
      nestedScripts(part.parts, found);
    } else if (part.type === "ParameterExpansion") {
      nestedScripts(part.operand?.parts, found);
      nestedScripts(parameterInnerParts(part), found);
    } else if (part.type === "ArithmeticExpansion") {
      nestedScripts(arithmeticParts(part.expression), found);
    }
  }
}

/**
 * Whether these parts hide code in quotes that do not quote there: inside double
 * quotes, in arithmetic and in a parameter's index, slice or replacement, a
 * single-quoted `$(…)` or backtick still runs (`$(( '$(cmd)' ))`,
 * `"${x:-'$(cmd)'}"`). The parser reads it as text, so it cannot be judged.
 */
export function hiddenCode(parts: WordPart[] | undefined, quoted = false): boolean {
  return (parts ?? []).some((part) => {
    if (part.type === "SingleQuoted" || part.type === "AnsiCQuoted") return quoted && /\$\(|`/.test(part.text);
    if (part.type === "DoubleQuoted" || part.type === "LocaleString") return hiddenCode(part.parts, true);
    if (part.type === "BraceExpansion" || part.type === "ExtendedGlob") return hiddenCode(part.parts, quoted);
    if (part.type === "ParameterExpansion") return hiddenCode(part.operand?.parts, quoted) || hiddenCode(parameterInnerParts(part), true);
    if (part.type === "ArithmeticExpansion") return hiddenCode(arithmeticParts(part.expression), true);
    return false;
  });
}

/**
 * Parts whose text bash reads again as arithmetic or as a pattern: arithmetic,
 * array indexes, `${x/…}`, `${x:…}`. `nestedScripts` judges the code in them;
 * a word with one of these that also names rm is refused all the same.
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

/** Launcher options that take a value as the next word (`sudo -u USER`, `nice -n N`). */
const LAUNCHER_VALUE_OPTIONS: Record<string, string> = {
  sudo: "ugCDhpRrtTU", doas: "uC", env: "uCS", nice: "n", ionice: "cnpPt", timeout: "ks", xargs: "nLlIsPdEa",
  watch: "nw", stdbuf: "ioe", parallel: "jnNSaLlI", caffeinate: "tw", taskpolicy: "cdgl", flock: "wE", exec: "a",
};
const LONG_VALUE_OPTIONS = new Set(["--user", "--group", "--chdir", "--unset", "--adjustment", "--kill-after", "--signal", "--max-args", "--max-procs", "--interval"]);
/** Launchers whose first operand is not the command (`timeout 5 cmd`, `flock file cmd`, `chrt 10 cmd`). */
const LEADING_OPERAND = new Set(["timeout", "gtimeout", "flock", "chrt"]);

/**
 * The index of the first opaque word that sits where a launcher runs its
 * command (`sudo $X`, `find . -exec $X {} ;`), or -1. An opaque word that is
 * an option value, a variable assignment or find's folder is not the command.
 */
export function opaqueCommandIndex(launcher: string, args: Word[], literal: (word: Word) => string | null): number {
  if (launcher === "find") {
    for (let i = 0; i < args.length - 1; i++) {
      if (/^-(exec|execdir|ok|okdir)$/.test(literal(args[i]!) ?? "") && literal(args[i + 1]!) === null) return i + 1;
    }
    return -1;
  }
  const valueOptions = LAUNCHER_VALUE_OPTIONS[launcher] ?? "";
  let operandSeen = !LEADING_OPERAND.has(launcher);
  for (let i = 0; i < args.length; i++) {
    const value = literal(args[i]!);
    if (value === "--") { return i + 1 < args.length && literal(args[i + 1]!) === null ? i + 1 : -1; }
    if (value !== null && value.startsWith("-") && value.length > 1) {
      const short = value.startsWith("--") ? null : value.slice(1);
      if (LONG_VALUE_OPTIONS.has(value) || (short !== null && valueOptions.includes(short[short.length - 1]!) && !/\d$/.test(short))) i++;
      continue;
    }
    if (launcher === "env" && /^[A-Za-z_]\w*=/.test(args[i]!.text)) continue;
    if (!operandSeen) { operandSeen = true; continue; }
    return value === null ? i : -1;
  }
  return -1;
}
