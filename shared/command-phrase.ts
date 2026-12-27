/**
 * WHAT A SHELL COMMAND DOES, in one short sentence, for the rows that name it:
 * the chat's tool row, the "working" line, the sidebar, the live commands.
 *
 * Only from what the command already carries, never from a model: the
 * description the agent wrote, else the script it runs, else its verb. A
 * program this table does not know gets no sentence (null): the caller then
 * shows the command itself, which beats an invented explanation.
 *
 * PURE: it runs on every render of a row.
 */

const MAX_PHRASE = 80;
/** A command this long is a program of its own: only its head is read. */
const MAX_PARSED = 2000;

const cut = (s: string, max = MAX_PHRASE): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const base = (path: string): string => path.replace(/\/+$/, '').split('/').pop() || path;

/** Words of each step of a command line: quote-aware, split on `&&`, `||`, `;`, `&` and newlines; a pipe keeps its first stage. */
function steps(command: string): string[][] {
  // The body of a heredoc is data, not commands.
  const heredoc = /<<-?\s*["']?\w+["']?[^\n]*/.exec(command);
  const src = heredoc ? command.slice(0, heredoc.index + heredoc[0].length) : command;
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let has = false;
  let quote = '';
  let piped = false;
  const endWord = () => {
    if (has && !piped) words.push(word);
    word = '';
    has = false;
  };
  const endStep = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
    piped = false;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && i + 1 < src.length) word += src[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < src.length) {
      const next = src[++i]!;
      if (next !== '\n') { word += next; has = true; }
    } else if (c === '#' && !has) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\n' || c === ';') {
      endStep();
    } else if (c === '&' && src[i - 1] !== '>' && src[i + 1] !== '>') {
      endStep();
      if (src[i + 1] === '&') i++;
    } else if (c === '|') {
      if (src[i + 1] === '|') { endStep(); i++; } else { endWord(); piped = true; }
    } else {
      word += c;
      has = true;
    }
  }
  endStep();
  return out;
}

/** Steps that only prepare the ground: said only when there is nothing else. */
const SETUP = new Set(['cd', 'export', 'set', 'unset', 'source', '.', 'true', 'echo', 'printf', 'sleep', 'pushd', 'popd', 'wait', 'exit', 'trap', 'mkdir', 'fi', 'done', 'then', 'else', 'do', '{', '}', '(', ')']);
/** Words that wrap the real program. */
const WRAPPERS = new Set(['sudo', 'time', 'nohup', 'nice', 'env', 'command', 'exec', 'stdbuf', 'timeout', 'with-network-secrets', 'then', 'else', 'do']);

/** The step without `VAR=value`, wrappers, their options and their redirects. */
function unwrap(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (/^[A-Za-z_]\w*=/.test(w)) i++;
    else if (WRAPPERS.has(w) && i + 1 < words.length) {
      i++;
      while (i < words.length - 1 && /^(-|\d+[smhd]?$)/.test(words[i]!)) i++;
    } else break;
  }
  return words.slice(i);
}

/** Where a step writes its output (`> file`, `>> file`), if it does. */
function redirectTarget(words: string[]): string | undefined {
  for (let i = 0; i < words.length; i++) {
    const m = /^1?>>?(.*)$/.exec(words[i]!);
    if (!m) continue;
    const target = m[1] || words[i + 1];
    if (target && !target.startsWith('&') && target !== '/dev/null') return target;
  }
  return undefined;
}

/** Arguments that are neither options nor redirects. */
function operands(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (/^\d*(>>?|<<?)$/.test(a)) i++;
    else if (!/^(-|\d*[<>])/.test(a)) out.push(a);
  }
  return out;
}

const named = (verb: string, target: string | undefined, fallback: string): string =>
  target ? `${verb} ${base(target)}` : fallback;

const GIT: Record<string, string> = {
  status: 'Controlla lo stato di git', diff: 'Guarda le differenze', log: 'Legge la cronologia git', // allow-italian: shared module, phrases move to i18n in card 8814b239
  show: 'Guarda un commit', add: 'Prepara i file per il commit', commit: 'Fa un commit', push: 'Invia i commit al remoto', // allow-italian: shared module, phrases move to i18n in card 8814b239
  pull: 'Scarica e unisce dal remoto', fetch: 'Scarica le novità dal remoto', checkout: 'Cambia ramo', switch: 'Cambia ramo', // allow-italian: shared module, phrases move to i18n in card 8814b239
  merge: 'Unisce un ramo', rebase: 'Riallinea il ramo', branch: 'Gestisce i rami', stash: 'Mette da parte le modifiche', // allow-italian: shared module, phrases move to i18n in card 8814b239
  clone: 'Clona un repository', restore: 'Ripristina dei file', reset: 'Annulla modifiche git', worktree: 'Gestisce i worktree', // allow-italian: shared module, phrases move to i18n in card 8814b239
  blame: 'Guarda chi ha scritto le righe', grep: 'Cerca nel repository', 'cherry-pick': 'Copia un commit', // allow-italian: shared module, phrases move to i18n in card 8814b239
};

function gitPhrase(args: string[]): string {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) i += args[i] === '-C' || args[i] === '-c' ? 2 : 1;
  const sub = args[i] ?? '';
  if (sub === 'checkout' && args.includes('--')) return 'Ripristina dei file'; // allow-italian: shared module, phrases move to i18n in card 8814b239
  return GIT[sub] ?? (sub ? `Lancia git ${sub}` : 'Lancia git');
}

/** `bun` / `npm` / `pnpm` / `yarn`. */
function packagePhrase(program: string, args: string[]): string | null {
  const rest = args.filter((a, i) => !a.startsWith('-') && args[i - 1] !== '--cwd' && args[i - 1] !== '--filter');
  const [sub, ...more] = rest;
  if (!sub) return program === 'yarn' ? 'Installa le dipendenze' : null; // allow-italian: shared module, phrases move to i18n in card 8814b239
  if (sub === 'install' || sub === 'i' || sub === 'ci') return more[0] ? `Installa ${more[0]}` : 'Installa le dipendenze'; // allow-italian: shared module, phrases move to i18n in card 8814b239
  if (sub === 'add') return more[0] ? `Installa ${more[0]}` : 'Installa un pacchetto'; // allow-italian: shared module, phrases move to i18n in card 8814b239
  if (sub === 'remove' || sub === 'uninstall') return more[0] ? `Rimuove ${more[0]}` : 'Rimuove un pacchetto';
  if (sub === 'test' || sub === 't') return more[0] ? `Lancia i test di ${base(more[0])}` : 'Lancia i test';
  if (sub === 'run' || sub === 'run-script') return more[0] ? scriptPhrase(more[0]) : 'Elenca gli script'; // allow-italian: shared module, phrases move to i18n in card 8814b239
  if (sub === 'x' || sub === 'exec' || sub === 'dlx') return more[0] ? phraseOfStep(args.slice(args.indexOf(more[0]))) : null;
  if (sub === 'build' && program === 'bun') return 'Compila con Bun'; // allow-italian: shared module, phrases move to i18n in card 8814b239
  if (program === 'bun' && !/[./]/.test(sub)) return scriptPhrase(sub);
  if (program === 'npm') return null;
  return scriptPhrase(sub);
}

/** A script by its name in a manifest or by its file. */
function scriptPhrase(script: string): string {
  return `Lancia lo script ${/\.(sh|[cm]?[jt]sx?|py|rb)$/.test(script) ? base(script) : script}`; // allow-italian: shared module, phrases move to i18n in card 8814b239
}

const CARGO: Record<string, string> = {
  build: 'Compila il progetto Rust', test: 'Lancia i test Rust', check: 'Controlla il codice Rust', // allow-italian: shared module, phrases move to i18n in card 8814b239
  clippy: 'Lancia il linter Rust', fmt: 'Formatta il codice Rust', run: 'Avvia il programma Rust', // allow-italian: shared module, phrases move to i18n in card 8814b239
};

function hostOf(args: string[]): string | undefined {
  const url = args.find((a) => /^https?:\/\//.test(a));
  if (!url) return undefined;
  try { return new URL(url).host; } catch { return undefined; }
}

/** The sentence of ONE unwrapped step, or null for a program the table has no words for. */
function phraseOfStep(words: string[]): string | null {
  const [first = '', ...args] = words;
  const program = base(first);
  const ops = operands(args);
  const out = redirectTarget(args);
  switch (program) {
    case 'git': return gitPhrase(args);
    case 'gh': return args[0] === 'pr' && args[1] === 'create' ? 'Apre una pull request' : 'Interroga GitHub'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'bun': case 'npm': case 'pnpm': case 'yarn': return packagePhrase(program, args);
    case 'bunx': case 'npx': return ops[0] ? phraseOfStep(args.slice(args.indexOf(ops[0]))) : null;
    case 'cargo': return CARGO[ops[0] ?? ''] ?? null;
    case 'make': case 'just': return ops[0] ? `Lancia ${program} ${ops[0]}` : `Lancia ${program}`;
    case 'tsc': return 'Controlla i tipi'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'eslint': return 'Controlla il codice con ESLint'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'playwright': return args[0] === 'test' ? 'Lancia i test end-to-end' : 'Usa Playwright';
    case 'jest': case 'vitest': case 'pytest': return 'Lancia i test';
    case 'vite': return args[0] === 'build' ? 'Compila il client' : 'Avvia il server di sviluppo'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'next': return args[0] === 'build' ? 'Compila il progetto' : 'Avvia il server di sviluppo'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'ls': case 'tree': return ops[0] ? `Elenca i file di ${base(ops[0])}` : 'Elenca i file';
    case 'cat':
      if (out) return `Scrive ${base(out)}`;
      return named('Legge', ops[0], 'Legge un file'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'head': case 'less': case 'more': return named('Legge', ops.find((o) => !/^\d+$/.test(o)), 'Legge un testo');
    case 'tail': return named(args.includes('-f') ? 'Segue' : 'Legge', ops.find((o) => !/^\d+$/.test(o)), 'Legge la fine di un testo'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'rg': case 'grep': return ops[0] ? `Cerca «${cut(ops[0], 40)}»` : 'Cerca nei file'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'find': case 'fd': return ops[0] && program === 'find' ? `Cerca file in ${base(ops[0])}` : 'Cerca dei file'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'wc': return named('Conta le righe di', ops[0], 'Conta le righe'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'sed': return args.some((a) => a.startsWith('-i')) ? named('Modifica', ops[1], 'Modifica un file') : named('Legge', ops[1], 'Filtra un testo'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'awk': case 'jq': case 'sort': case 'uniq': case 'cut': case 'tr': return 'Filtra un testo'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'mkdir': return named('Crea la cartella', ops[0], 'Crea una cartella'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'touch': return named('Crea', ops[0], 'Crea un file'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'rm': return ops.length > 1 ? 'Elimina dei file' : named('Elimina', ops[0], 'Elimina dei file'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'cp': return named('Copia', ops[0], 'Copia dei file'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'mv': return named('Sposta', ops[0], 'Sposta dei file'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'chmod': case 'chown': return 'Cambia i permessi'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'curl': case 'wget': { const host = hostOf(args); return host ? `Chiama ${host}` : 'Fa una richiesta HTTP'; } // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'python': case 'python3': case 'node': case 'ruby': case 'bash': case 'sh': case 'zsh': {
      if (args.some((a) => a === '-c' || a === '-e' || a === '-lc')) return `Lancia codice ${program.startsWith('python') ? 'Python' : program === 'node' ? 'JavaScript' : 'di shell'}`;
      if (args[0] === '-m' && args[1]) return args[1] === 'pytest' ? 'Lancia i test' : `Lancia il modulo ${args[1]}`;
      return ops[0] && ops[0] !== '-' ? scriptPhrase(ops[0]) : null;
    }
    case 'pip': case 'pip3': case 'apt': case 'apt-get': case 'brew':
      return ops[0] === 'install' ? (ops[1] ? `Installa ${ops[1]}` : 'Installa pacchetti') : null; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'docker':
      if (ops[0] === 'compose') return ops[1] === 'up' ? 'Avvia i container' : ops[1] === 'down' ? 'Ferma i container' : 'Gestisce i container'; // allow-italian: shared module, phrases move to i18n in card 8814b239
      return ops[0] === 'build' ? 'Costruisce un’immagine Docker' : 'Gestisce i container'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'ssh': return ops[0] ? `Si collega a ${ops[0].replace(/^.*@/, '')}` : 'Si collega via SSH'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'ps': case 'pgrep': return 'Elenca i processi';
    case 'kill': case 'pkill': case 'killall': return 'Ferma un processo'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'lsof': return 'Controlla porte e file aperti'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'df': case 'du': return 'Controlla lo spazio su disco'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'which': return named('Cerca il programma', ops[0], 'Cerca un programma'); // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'sleep': return ops[0] ? `Aspetta ${/^\d+$/.test(ops[0]) ? `${ops[0]} s` : ops[0]}` : 'Aspetta'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'echo': case 'printf': return out ? `Scrive ${base(out)}` : 'Stampa un testo'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    case 'tar': case 'unzip': case 'zip': return 'Gestisce un archivio';
    case 'for': case 'while': case 'until': return 'Ripete un comando in ciclo'; // allow-italian: shared module, phrases move to i18n in card 8814b239
    default:
      // A script run by its path says its own name.
      return /^\.{0,2}\/|\//.test(first) && /\.(sh|[cm]?[jt]s|py|rb)$/.test(first) ? scriptPhrase(first) : null;
  }
}

/**
 * The sentence for a command: its own description when it has one, else the
 * first step that does something, read by its script or verb. Null when
 * nothing honest can be said.
 */
export function describeCommand(command: string | undefined, description?: unknown): string | null {
  if (typeof description === 'string') {
    const given = description.replace(/\s+/g, ' ').trim();
    if (given) return cut(given);
  }
  const all = steps((command ?? '').slice(0, MAX_PARSED)).map(unwrap).filter((w) => w.length);
  // A loop is one thing, whatever its body says.
  const loop = all.find((w) => w[0] === 'for' || w[0] === 'while' || w[0] === 'until');
  const real = loop ? [loop] : all.filter((w) => !SETUP.has(base(w[0]!)) || !!redirectTarget(w));
  const chosen = real.length ? real : all.filter((w) => w[0] !== 'cd').slice(0, 1);
  if (!chosen.length) return null;
  const said = phraseOfStep(chosen[0]!);
  if (!said) return null;
  // Other steps that do something are announced, not listed.
  return cut(chosen.length > 1 ? `${said}, poi altro` : said); // allow-italian: shared module, phrases move to i18n in card 8814b239
}

/** `commandSaid` of a tool as a session reports it: only a shell tool has a command to describe. */
export function commandSaid(tool: { name: string; input?: unknown } | undefined): string | undefined {
  if (!tool || !/(^|__)(bash|shell|exec|exec_command|terminal|run_command)$/i.test(tool.name)) return undefined;
  const input = (tool.input ?? {}) as { command?: unknown; cmd?: unknown; description?: unknown };
  const command = typeof input.command === 'string' ? input.command : typeof input.cmd === 'string' ? input.cmd : undefined;
  return describeCommand(command, input.description) ?? undefined;
}

/**
 * The name of a live command row. The server names a command by its
 * description, else by its first line cut (`commandLabel`): in the second case
 * the row says what it does instead.
 */
export function commandRowName(name: string, command: string): string {
  const flat = (s: string) => s.replace(/\s+/g, ' ').replace(/…$/, '').trim();
  return flat(command).startsWith(flat(name)) ? (describeCommand(command) ?? name) : name;
}
