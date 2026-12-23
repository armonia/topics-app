/**
 * What a shell command does, in a sentence, for the hover card on a Shell row
 * (CHAT-USAB-02). Pure: a small dictionary of the programs agents run all day
 * and of their common options. A program it does not know is still named, with
 * no made-up explanation.
 */

export interface CommandExplanation {
  program: string;
  /** What the program does, or undefined when it is not in the dictionary. */
  summary?: string;
  /** Options found on the command that the dictionary knows. */
  options: { flag: string; meaning: string }[];
  /** True when the command pipes into another one. */
  piped: boolean;
}

const PROGRAMS: Record<string, { summary: string; flags?: Record<string, string> }> = {
  rg: { summary: 'searches a pattern in files (ripgrep)', flags: { '-n': 'prints the line number', '-i': 'ignores case', '-l': 'lists only the file names', '-w': 'matches whole words', '-g': 'filters files by glob', '-C': 'shows lines of context', '-F': 'treats the pattern as plain text' } },
  grep: { summary: 'searches a pattern in files', flags: { '-n': 'prints the line number', '-i': 'ignores case', '-r': 'searches folders recursively', '-l': 'lists only the file names', '-v': 'inverts the match', '-E': 'uses extended regular expressions' } },
  git: { summary: 'runs a Git command', flags: { '--oneline': 'one line per commit', '--stat': 'shows a summary of changes', '-C': 'runs in another folder' } },
  bun: { summary: 'runs Bun (scripts, tests, installs)', flags: { '--filter': 'selects the tests by name' } },
  npm: { summary: 'runs npm (scripts, installs)' },
  node: { summary: 'runs a Node.js script' },
  ls: { summary: 'lists the files of a folder', flags: { '-l': 'long format', '-a': 'includes hidden files', '-h': 'human sizes', '-t': 'newest first' } },
  cat: { summary: 'prints a file' },
  head: { summary: 'prints the first lines of the input', flags: { '-n': 'sets how many lines' } },
  tail: { summary: 'prints the last lines of the input', flags: { '-n': 'sets how many lines', '-f': 'follows new lines' } },
  find: { summary: 'looks for files by name or property', flags: { '-name': 'matches the file name', '-type': 'filters by file type', '-maxdepth': 'limits the depth' } },
  wc: { summary: 'counts lines, words or bytes', flags: { '-l': 'counts lines' } },
  sed: { summary: 'edits a text stream', flags: { '-n': 'prints only what is asked', '-i': 'edits the file in place' } },
  mkdir: { summary: 'creates a folder', flags: { '-p': 'creates the parents too' } },
  rm: { summary: 'deletes files', flags: { '-r': 'recursive', '-f': 'no confirmation' } },
  cp: { summary: 'copies files', flags: { '-r': 'copies folders too' } },
  mv: { summary: 'moves or renames a file' },
  curl: { summary: 'makes an HTTP request', flags: { '-s': 'silent', '-X': 'sets the HTTP method', '-H': 'adds a header' } },
  echo: { summary: 'prints text' },
  sort: { summary: 'sorts lines' },
  tsc: { summary: 'type-checks the TypeScript project' },
  python3: { summary: 'runs a Python script' },
};

/** The first word that is a program: skips `VAR=value` and `sudo`/`time`. */
function programOf(words: string[]): { program: string; at: number } | null {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === 'sudo' || w === 'time') continue;
    return { program: w.replace(/^.*\//, ''), at: i };
  }
  return null;
}

export function explainCommand(command: string): CommandExplanation | null {
  const firstStage = command.split(/\s*(?:\|\||&&|\||;)\s*/)[0] ?? '';
  const piped = /\|(?!\|)/.test(command);
  const words = firstStage.trim().split(/\s+/).filter(Boolean);
  const found = programOf(words);
  if (!found) return null;
  const entry = PROGRAMS[found.program];
  const options: CommandExplanation['options'] = [];
  if (entry?.flags) {
    for (const w of words.slice(found.at + 1)) {
      if (!w.startsWith('-')) continue;
      // `-nE` is `-n` and `-E`: single-letter clusters are split.
      const candidates = /^-[A-Za-z]{2,}$/.test(w) ? [...w.slice(1)].map((c) => `-${c}`) : [w.split('=')[0]!];
      for (const c of candidates) {
        const meaning = entry.flags[c];
        if (meaning && !options.some((o) => o.flag === c)) options.push({ flag: c, meaning });
      }
    }
  }
  return { program: found.program, summary: entry?.summary, options, piped };
}
