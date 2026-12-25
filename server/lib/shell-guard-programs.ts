/**
 * What the shell guard reads of the programs of `sed`, `awk` and `perl`: which words are a regex and no glob,
 * and which files a sed program names.
 */
import type { Word } from "./shell-guard";

export const GLOB = /[*?[]/;

/** A perl program that only substitutes: no `e` flag, nothing run or read in what it writes. */
const PURE_SUBSTITUTION = /^\s*(s|y|tr)\/(?:\\.|[^\\/])*\/(?:\\.|[^\\/<`@{])*\/[gimsxrpI0-9]*\s*;?\s*$/;

/** The words whose wildcards are a regex: the lone program, or each plain substitution `sed` takes after `-e`. */
export function programWords(name: string, words: Word[]): Set<Word> {
  const one = programWord(name, words);
  const given = /^g?sed$/.test(name)
    ? words.filter((w, i) => words[i - 1]?.text === "-e" && w.quoted && !w.bare && PURE_SUBSTITUTION.test(w.text))
    : [];
  return new Set(one ? [one, ...given] : given);
}

/** The files a sed program reads or writes (`r`, `R`, `w`, `W`): the rest of the command, after an address or a flag. */
export function namedByProgram(program: string): string[] {
  const out: string[] = [];
  for (const part of program.split(/[;\n{}]/)) {
    if (part.length > 4096) continue;
    for (const m of part.matchAll(/[rRwW]/g)) {
      const file = part.slice(m.index + 1).trim();
      // Sed expands no wildcard in these names.
      if (file && !GLOB.test(file) && /(^|[0-9$!/]|\/[gpimI0-9]*)\s*$/.test(part.slice(0, m.index))) out.push(file);
    }
  }
  return out;
}

/**
 * The one word of `sed`, `awk` or `perl` whose wildcards are a regex: the program, written whole inside quotes.
 * For sed and awk it is the first word that is no option, and only when no option gives a program; for perl,
 * which takes its program from `-e`, only a plain substitution. Anything that could run or read is judged whole.
 */
function programWord(name: string, words: Word[]): Word | null {
  const texts = words.map((w) => w.text);
  let found: Word | undefined;
  if (name === "perl") {
    const at = texts.flatMap((a, i) => (/^-[a-zA-Z0-9]*[eE]$/.test(a) ? [i] : []));
    found = at.length === 1 && PURE_SUBSTITUTION.test(texts[at[0]! + 1] ?? "") && !/\(\?\??\{/.test(texts[at[0]! + 1]!) ? words[at[0]! + 1] : undefined;
  } else if (/^(g?sed|[gmn]?awk)$/.test(name)) {
    const isStream = name.endsWith("sed");
    if (texts.some((a) => (isStream ? /^-[a-zA-Z]*[ef]|^--(exp|fil)/ : /^-[a-zA-Z]*[efE]|^--(fil|sou|exe)/).test(a))) return null;
    found = words.find((w, i) => w.text !== "" && !w.text.startsWith("-") && !(!isStream && /^-[Fv]$/.test(texts[i - 1] ?? "")));
    // Sed's `e` runs a command; an awk string can name a file to open or a command to run.
    if (found && (isStream ? /(^|[;{}0-9$/\s])e(\s|;|$)|\/[gpimI0-9]*e[gpimI0-9]*\s*(;|}|$)/ : /"|system|getline/).test(found.text)) return null;
  }
  return found && found.quoted && !found.bare ? found : null;
}
