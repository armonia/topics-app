/**
 * A SHELL SCRIPT AS THE PROGRAMS IT RUNS, the first step of `shell-reading.ts`.
 *
 * Not a shell: a splitter that respects what would otherwise be mistaken for
 * commands (quotes, `$( )`, comments, redirections, heredoc bodies). It never
 * runs, expands or validates anything, and any string gives some answer.
 */

export interface ShellStage {
  /** The program and its words, without their quotes; a `$VAR` stays as written. */
  words: string[];
  /** The next stage reads this one's output. */
  piped: boolean;
  /** The body of the heredoc this program reads. */
  heredoc?: string;
  /** The file the output goes to. */
  writesTo?: string;
}

const MAX_COMMAND = 20_000;
/** Marks, in the script, where heredoc number N was: no command carries it. */
const HEREDOC_MARK = '\u0001';
/** In front of a name the script defines as a function (`name() { … }`): its body is read where it is written. */
export const FUNCTION_MARK = '\u0002';

/** Takes the heredoc bodies out of a script: a body is data, not commands. */
function takeHeredocs(script: string): { script: string; bodies: string[] } {
  const bodies: string[] = [];
  const lines = script.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    const open = /(?<!<)<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line);
    if (!open) { out.push(line); continue; }
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j]!.trim() !== open[2]) body.push(lines[j++]!);
    line = line.replace(open[0], ` ${HEREDOC_MARK}${bodies.length} `);
    out.push(line);
    bodies.push(body.join('\n'));
    i = j;
  }
  return { script: out.join('\n'), bodies };
}

/** Where the substitution opened at `i` ends: `` `…` ``, `$( … )`, `<( … )`. */
function endOfSubstitution(script: string, i: number): number {
  if (script[i] === '`') {
    const end = script.indexOf('`', i + 1);
    return end < 0 ? script.length : end;
  }
  let depth = 0;
  for (let j = i; j < script.length; j++) {
    if (script[j] === '(') depth++;
    else if (script[j] === ')' && --depth === 0) return j;
  }
  return script.length;
}

function endOfQuote(script: string, i: number): number {
  const quote = script[i]!;
  let j = i + 1;
  while (j < script.length && script[j] !== quote) j += quote === '"' && script[j] === '\\' ? 2 : 1;
  return j;
}

export function splitShell(source: string): ShellStage[] {
  const { script, bodies } = takeHeredocs(source.slice(0, MAX_COMMAND));
  const stages: ShellStage[] = [];
  let stage: ShellStage = { words: [], piped: false };
  let word: string | null = null;
  /** What the next word is, when it is not an argument: a file to write, or a redirection nobody reads. */
  let target: 'out' | 'other' | null = null;

  const endWord = () => {
    if (word === null) return;
    if (word.startsWith(HEREDOC_MARK)) stage.heredoc = bodies[Number(word.slice(1))];
    else if (target === 'out') { if (!word.startsWith('/dev/')) stage.writesTo = word; }
    else if (target === null) stage.words.push(word);
    target = null;
    word = null;
  };
  const endStage = (piped = false) => {
    endWord();
    target = null;
    if (stage.words.length || stage.heredoc !== undefined || stage.writesTo) stages.push({ ...stage, piped });
    stage = { words: [], piped: false };
  };

  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    const next = script[i + 1];
    if (c === '\\') { if (next !== '\n') word = (word ?? '') + (next ?? ''); i++; }
    else if (c === "'" || c === '"') { const end = endOfQuote(script, i); word = (word ?? '') + script.slice(i + 1, end); i = end; }
    else if (c === '`' || ((c === '$' || c === '<') && next === '(')) { const end = endOfSubstitution(script, i); word = (word ?? '') + script.slice(i, end + 1); i = end; }
    else if (c === '#' && word === null) { while (i + 1 < script.length && script[i + 1] !== '\n') i++; }
    else if (c === '(' && next === ')' && word !== null) { word = `${FUNCTION_MARK}${word}`; endStage(); i++; }
    else if (c === '\n' || c === ';' || c === '(' || c === ')') endStage();
    else if (c === '&') {
      if (next === '>') { endWord(); target = 'out'; i += script[i + 2] === '>' ? 2 : 1; }
      else { endStage(); if (next === '&') i++; }
    }
    else if (c === '|') { endStage(next !== '|'); if (next === '|' || next === '&') i++; }
    else if (c === '>') {
      const descriptor = word !== null && /^\d$/.test(word) ? word : null;
      if (descriptor) word = null;
      endWord();
      if (script[i + 1] === '>') i++;
      if (script[i + 1] === '&') { i++; while (/[\d-]/.test(script[i + 1] ?? '')) i++; }
      else target = descriptor === '2' ? 'other' : 'out';
    }
    else if (c === '<') { endWord(); target = 'other'; if (next === '<') i += 2; }
    else if (c === ' ' || c === '\t') endWord();
    else word = (word ?? '') + c;
  }
  endStage();
  return stages;
}
