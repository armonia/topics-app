/**
 * What the new-tab field proposes for a text (NEWTAB-ARC-02, NEWTAB-ARC-03).
 *
 * One pure function, `newTabCandidates`: the same text over the same context
 * gives the same rows in the same order. No model, no network, no clock: what
 * the server knows (files, scripts) is part of the context, and a list that has
 * not arrived yet is simply an empty one.
 *
 * The first row is what Enter does, so the order IS the behaviour. Two rules
 * are not about taste:
 *   - a command runs on Enter only when the project declares it as a script,
 *     or when the text starts with `$`. Anything else that reads like a command
 *     goes to the chat, with «run» as the second row;
 *   - the script has to be the WHOLE text. A line that starts like a script and
 *     goes on with `&&` is not one.
 */
import { toNavigableUrl } from './browserNavUrl';
import { rankPaths } from './fuzzyScore';
import { findHistoryRows, type HistoryRow } from './historyRows';

/** Past this many characters a text is being written, not looked up. */
const LONG_TEXT = 500;
/** Most rows for one text: beyond this it is a list to read, not a choice. */
const ROWS_MAX = 6;
const HISTORY_ROWS_MAX = 8;
const OTHER_OBJECTS_MAX = 3;
const LOOKUP_MAX_CHARS = 120;

export interface NewTabChat { id: string; name: string; at: number; projectPath?: string }
export interface NewTabProject { path: string; name: string; /** The sidebar folder it is filed in, as a path of names. */ folder?: string }
/** A sidebar folder, found by name. `inside`: the folders that hold it. */
export interface NewTabFolder { id: string; name: string; inside: string }
export interface NewTabScript { name: string; argv: readonly string[]; /** The manifest that declares it. */ from: string; /** The command the manifest declares. */ detail?: string }
export interface NewTabWebTab { paneId: string; title: string; url: string }
export interface NewTabVisit { url: string; title: string; at: number; favicon?: string; /** Opened by an agent: its browser context. */ agent?: string }
/** A page of Topics and the words that name it, in the person's language. */
export interface NewTabPlace { id: string; words: readonly string[] }

export interface NewTabSources {
  chats: readonly NewTabChat[];
  projects: readonly NewTabProject[];
  folders?: readonly NewTabFolder[];
  /** Relative to the project the tab is in. */
  files: readonly string[];
  scripts: readonly NewTabScript[];
  tabs: readonly NewTabWebTab[];
  visits: readonly NewTabVisit[];
  places: readonly NewTabPlace[];
  history: readonly HistoryRow[];
  historyWords: readonly string[];
  /** What a person types to start or open a project. */
  projectWords: readonly string[];
  slashCommands: readonly string[];
  /** What can be done by name: its label, then its explanation. */
  actions: readonly { id: string; label: string; hint: string; /** The page of Topics it opens, when `places` has it too. */ place?: string }[];
  /** The terminal agents installed here, with what a person may call them. */
  agents: readonly { id: string; words: readonly string[] }[];
  projectPath?: string;
  /** False where the tab can only be a web page (a topic's browser window). */
  canConvert: boolean;
}

export type NewTabAskAbout = 'text' | 'page' | 'file' | 'command' | 'images';

export type NewTabCandidate = { key: string } & (
  | { kind: 'ask'; text: string; about: NewTabAskAbout; filePath?: string }
  | { kind: 'slash'; command: string }
  | { kind: 'chat'; topicId: string; name: string; at: number; projectPath?: string }
  | { kind: 'project'; path: string; name: string; folder?: string }
  | { kind: 'folder'; id: string; name: string; inside: string }
  /** The field limited to the projects, where one is also created. */
  | { kind: 'projects' }
  | { kind: 'create-project'; name: string }
  | { kind: 'tab'; paneId: string; name: string; url: string }
  | { kind: 'url'; url: string; name: string; at?: number; favicon?: string; agent?: string }
  | { kind: 'web'; query: string }
  /** `root` when it is not in the project of the field. */
  | { kind: 'file'; path: string; root?: string }
  | { kind: 'create-file'; path: string }
  | { kind: 'search-text'; query: string }
  | { kind: 'run'; command: string; script?: string }
  | { kind: 'agent'; agent: string }
  /** Something done by name: the theme, the layout, a form, a place of the hub. */
  | { kind: 'action'; id: string }
  | { kind: 'place'; id: string }
  | { kind: 'history'; row: HistoryRow }
  /** The whole history with its filters, looking for `query`. */
  | { kind: 'history-all'; query: string }
  | { kind: 'note' }
);

/** Lowercase, accents folded, every run of anything else one space. */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

interface Named<T> { hay: string; value: T; at: number }

interface FileIndex { lower: string[]; byName: Map<string, string[]> }

/** The sources with their search text built once: typing only reads it. */
export interface NewTabIndex {
  sources: NewTabSources;
  chats: Named<NewTabChat>[];
  projects: Named<NewTabProject>[];
  folders: Named<NewTabFolder>[];
  tabs: Named<NewTabWebTab>[];
  visits: Named<NewTabVisit>[];
  places: { id: string; words: string[] }[];
  historyWords: string[];
  actions: { id: string; label: string; hay: string }[];
  files: FileIndex;
}

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const bareUrl = (url: string): string => url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
const samePage = (url: string): string => bareUrl(url).toLowerCase();

/** By the list itself: chats change with every turn of every session, and
 *  re-reading 20,000 paths for each of them would land under the typing. */
const fileIndexes = new WeakMap<readonly string[], FileIndex>();

function indexFiles(files: readonly string[]): FileIndex {
  const known = fileIndexes.get(files);
  if (known) return known;
  const byName = new Map<string, string[]>();
  const lower = files.map((path) => {
    const l = path.toLowerCase();
    const name = baseName(l);
    const same = byName.get(name);
    if (same) same.push(path); else byName.set(name, [path]);
    return l;
  });
  const index = { lower, byName };
  fileIndexes.set(files, index);
  return index;
}

export function indexNewTab(sources: NewTabSources): NewTabIndex {
  const lastUse = new Map<string, number>();
  const chats = sources.chats.map((value) => {
    if (value.projectPath) lastUse.set(value.projectPath, Math.max(lastUse.get(value.projectPath) ?? 0, value.at));
    return { hay: ` ${fold(value.name)}`, value, at: value.at };
  });
  const page = (title: string, url: string) => ` ${fold(`${title} ${bareUrl(url)}`)}`;
  return {
    sources,
    chats,
    // A project is as recent as its last chat, a hair behind it: with the same
    // name in both, the chat is the more precise place.
    projects: sources.projects.map((value) => ({ hay: ` ${fold(value.name)}`, value, at: (lastUse.get(value.path) ?? 0) - 1 })),
    folders: (sources.folders ?? []).map((value) => ({ hay: ` ${fold(value.name)}`, value, at: 0 })),
    // An open tab is in use now.
    tabs: sources.tabs.map((value) => ({ hay: page(value.title, value.url), value, at: Number.MAX_SAFE_INTEGER })),
    visits: sources.visits.map((value) => ({ hay: page(value.title, value.url), value, at: value.at })),
    places: sources.places.map((p) => ({ id: p.id, words: p.words.map(fold).filter(Boolean) })),
    historyWords: sources.historyWords.map(fold).filter(Boolean),
    actions: sources.actions.map((a) => ({ id: a.id, label: ` ${fold(a.label)}`, hay: ` ${fold(`${a.label} ${a.hint}`)}` })),
    files: indexFiles(sources.files),
  };
}

// ── Reading the text ────────────────────────────────────────────────────────

/** Extensions a person creates by hand. `.md` and `.sh` are also country
 *  domains: a name ending in one of these is a file first. */
const FILE_EXTENSIONS = new Set((
  'md mdx txt csv tsv json jsonc yaml yml toml ini env xml html htm css scss less js jsx mjs cjs ts tsx mts cts '
  + 'py rb go rs java kt swift c h cc cpp hpp cs php lua sh bash zsh fish sql graphql vue svelte astro prisma tf lock log conf cfg svg tex rst'
).split(' '));

/** Those of them that are also the end of a real address: `bun.sh`, `docs.rs`. */
const DOMAIN_EXTENSIONS = new Set(['md', 'sh', 'rs', 'py', 'cc', 'tf']);

/** First words of a line meant for a shell. Only decides whether «run» is
 *  offered as the SECOND row: a word missing here costs a `$`, never a risk. */
const SHELL_WORDS = new Set((
  'rm mv cp ls cd mkdir rmdir touch cat less head tail grep rg sed awk find chmod chown ln du df ps kill pkill killall top '
  + 'curl wget ssh scp rsync ping dig sudo su sh bash zsh git gh npm npx pnpm yarn bun bunx deno node python python3 pip pip3 uv '
  + 'ruby gem bundle cargo rustc go make cmake docker podman kubectl helm terraform brew apt dd mkfs shutdown reboot launchctl '
  + 'systemctl open pbcopy pbpaste tar zip unzip sqlite3 psql mysql redis-cli wrangler vercel aws gcloud'
).split(' '));

/** How each tool calls a script, and the manifest that declares its scripts:
 *  `make build` is not the `build` of `package.json`. */
const SCRIPT_CALLS: readonly { call: RegExp; manifest: RegExp }[] = [
  { call: /^(?:npm|pnpm|yarn|bun)\s+run\s+(\S+)$/, manifest: /(^|\/)package\.json$/ },
  { call: /^npm\s+(test|start)$/, manifest: /(^|\/)package\.json$/ },
  { call: /^make\s+(\S+)$/, manifest: /(^|\/)(GNU)?makefile$/i },
  { call: /^just\s+(\S+)$/, manifest: /(^|\/)\.?justfile$/i },
  { call: /^deno\s+task\s+(\S+)$/, manifest: /(^|\/)deno\.jsonc?$/ },
];

function isLongText(text: string): boolean {
  return text.includes('\n') || text.length > LONG_TEXT;
}

function extensionOf(text: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(baseName(text));
  return m ? m[1].toLowerCase() : '';
}

/** A name that can become a file of the project: inside it, known extension,
 *  and short enough not to be a sentence about a file. */
function isNewFileName(text: string): boolean {
  if (text.startsWith('/') || text.startsWith('~') || text.split('/').includes('..')) return false;
  if (!/^[^\\:*?"<>|;&$`\n]+$/.test(text) || text.split(/\s+/).length > 4) return false;
  return FILE_EXTENSIONS.has(extensionOf(text)) && baseName(text).length > extensionOf(text).length + 1;
}

function isAddress(text: string): boolean {
  if (/\s/.test(text)) return false;
  if (/^(https?|file):\/\//i.test(text) || text.startsWith('about:')) return true;
  // A local path carries a second slash or a dot; a lone `/word` is a command.
  if (text.startsWith('/')) return text.includes('/', 1) || text.includes('.');
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#]|$)/i.test(text)) return true;
  const host = /^(?:[\p{L}\p{N}-]+\.)+(\p{L}{2,})(?::\d+)?(?:[/?#]\S*)?$/u.exec(text);
  // No site ends in `.ts`: `server.ts` is a file, in a project or without one.
  return !!host && (!FILE_EXTENSIONS.has(host[1].toLowerCase()) || DOMAIN_EXTENSIONS.has(host[1].toLowerCase()));
}

/** The declared script this text calls, whole, or null. */
function scriptCalled(text: string, scripts: readonly NewTabScript[]): NewTabScript | null {
  const whole = scripts.find((s) => s.argv.join(' ') === text);
  if (whole) return whole;
  for (const { call, manifest } of SCRIPT_CALLS) {
    const name = call.exec(text)?.[1];
    if (name) return scripts.find((s) => s.name === name && manifest.test(s.from)) ?? null;
  }
  return scripts.find((s) => s.name === text) ?? null;
}

const quote = (arg: string): string => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);

/** The line that runs a script: what the manifest declares, quoted. */
export function scriptCommand(script: NewTabScript): string {
  return script.argv.map(quote).join(' ');
}

// ── The rows ────────────────────────────────────────────────────────────────

const askRow = (text: string, about: NewTabAskAbout, filePath?: string): NewTabCandidate =>
  ({ key: 'ask', kind: 'ask', text, about, ...(filePath ? { filePath } : {}) });
const webRow = (query: string): NewTabCandidate => ({ key: 'web', kind: 'web', query });
const urlRow = (text: string): NewTabCandidate => ({ key: 'url', kind: 'url', url: toNavigableUrl(text), name: text });

export function newTabCandidates(rawText: string, index: NewTabIndex, opts: { images?: boolean } = {}): NewTabCandidate[] {
  const text = rawText.trim();
  const { sources } = index;
  if (!sources.canConvert) return webOnlyRows(text, index);
  if (opts.images) return [askRow(text, 'images')];
  if (!text) return [];

  // Before the length: a known command keeps its name however much follows it.
  if (/^\/[a-z0-9-]*(\s|$)/i.test(text)) {
    const typed = text.slice(1).toLowerCase();
    const word = typed.split(/\s/, 1)[0];
    const withArgs = /\s/.test(typed);
    const rows = sources.slashCommands
      .filter((c) => (withArgs ? c === `/${word}` : c.slice(1).toLowerCase().startsWith(word)))
      .slice(0, ROWS_MAX)
      .map((c): NewTabCandidate => ({ key: `slash:${c}`, kind: 'slash', command: withArgs ? text : c }));
    if (rows.length > 0) return rows;
    if (!isLongText(text)) return [askRow(text, 'text')];
  }

  if (isLongText(text)) {
    return sources.projectPath ? [askRow(text, 'text'), { key: 'note', kind: 'note' }] : [askRow(text, 'text')];
  }

  // `$ ls` is a line for a shell. The space is required: `$this->name fails`
  // is a question, and in a shell its `>` would empty a file.
  if (/^\$\s+[^\s\d]/.test(text)) {
    return [{ key: 'run', kind: 'run', command: text.slice(1).trim() }, askRow(text.slice(1).trim(), 'command')];
  }

  const script = scriptCalled(text, sources.scripts);
  if (script) {
    const command = text === script.name ? scriptCommand(script) : text;
    return withLead([{ key: 'run', kind: 'run', command, script: script.name }, askRow(text, 'command')], text, index);
  }

  const files = filesNamed(text, index);
  if (files.length > 0) {
    return [
      ...files.map((path): NewTabCandidate => ({ key: `file:${path}`, kind: 'file', path })),
      { key: 'search-text', kind: 'search-text', query: text },
      askRow(text, 'file', files[0]),
    ];
  }

  // Before the file names: `sh install.sh` ends like one.
  if (SHELL_WORDS.has(text.split(/\s/, 1)[0]) && /\s/.test(text) && !text.endsWith('?')) {
    return [askRow(text, 'command'), { key: 'run', kind: 'run', command: text }];
  }

  const newFile = !!sources.projectPath && isNewFileName(text);
  if (isAddress(text)) {
    const known = index.visits.some((v) => samePage(v.value.url) === samePage(text));
    if (newFile && !known) return [{ key: 'create-file', kind: 'create-file', path: text }, askRow(text, 'text'), urlRow(text)];
    return [urlRow(text), ...seenUnder(text, index), askRow(text, 'page')];
  }
  if (newFile) return [{ key: 'create-file', kind: 'create-file', path: text }, askRow(text, 'text')];

  // An agent of the terminal by its name, only when this machine has it.
  const agent = sources.agents.find((a) => a.words.some((w) => fold(w) === fold(text)));
  if (agent) return withLead([{ key: `agent:${agent.id}`, kind: 'agent', agent: agent.id }, askRow(text, 'text')], text, index);

  if (sources.projectWords.some((w) => fold(w) === fold(text))) {
    return withLead([{ key: 'projects', kind: 'projects' }, askRow(text, 'text')], text, index);
  }

  const history = historyNamed(text, index);
  if (history.length > 0) return [...history, askRow(text, 'text')];

  const folded = fold(text);
  const place = index.places.find((p) => p.words.includes(folded));
  if (place) return withLead([{ key: `place:${place.id}`, kind: 'place', id: place.id }, askRow(text, 'text')], text, index);

  return objectsAndChat(text, index);
}

/** The files this text names whole, the nearest to the root first. */
function filesNamed(text: string, index: NewTabIndex): string[] {
  const { projectPath, files } = index.sources;
  if (text.length > LOOKUP_MAX_CHARS || !projectPath) return [];
  const root = `${projectPath}/`;
  const wanted = (text.startsWith(root) ? text.slice(root.length) : text).toLowerCase();
  const named = wanted.includes('/')
    ? files.filter((_, i) => index.files.lower[i] === wanted || index.files.lower[i].endsWith(`/${wanted}`))
    // A bare word with no dot is a name only when the file has none either
    // (`Makefile`): `store` alone must not open one of forty.
    : [...(index.files.byName.get(wanted) ?? [])];
  return named
    .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length || a.localeCompare(b))
    .slice(0, OTHER_OBJECTS_MAX);
}

function filesContaining(text: string, index: NewTabIndex, limit: number): NewTabCandidate[] {
  const q = text.toLowerCase();
  if (limit <= 0 || /\s/.test(q) || q.length < 3 || q.length > LOOKUP_MAX_CHARS) return [];
  // A plain `includes` narrows the list before the scoring, which on every path
  // of a big project does not fit in the frame of a keystroke.
  const hits = index.sources.files.filter((_, i) => index.files.lower[i].includes(q));
  return rankPaths(hits, text, limit).map((path) => ({ key: `file:${path}`, kind: 'file', path }));
}

/** Pages already seen on the same address, deeper than the one typed. */
function seenUnder(text: string, index: NewTabIndex): NewTabCandidate[] {
  const typed = samePage(text);
  const out: NewTabCandidate[] = [];
  // The person's pages before the agents'.
  for (const { value } of [...index.visits].sort((a, b) => Number(!!a.value.agent) - Number(!!b.value.agent))) {
    const seen = samePage(value.url);
    if (seen === typed || !seen.startsWith(typed)) continue;
    out.push({ key: `url:${value.url}`, kind: 'url', url: value.url, name: bareUrl(value.url), at: value.at, favicon: value.favicon, agent: value.agent });
    if (out.length === 2) break;
  }
  return out;
}

function historyNamed(text: string, index: NewTabIndex): NewTabCandidate[] {
  const folded = fold(text);
  const word = index.historyWords.find((w) => folded === w || folded.startsWith(`${w} `));
  if (!word) return [];
  const terms = folded.slice(word.length).split(' ').filter(Boolean);
  return index.sources.history
    .filter((r) => {
      if (terms.length === 0) return true;
      const hay = fold(`${r.label} ${r.detail} ${r.url ?? ''}`);
      return terms.every((t) => hay.includes(t));
    })
    .slice(0, HISTORY_ROWS_MAX)
    .map((row): NewTabCandidate => ({ key: `history:${row.id}`, kind: 'history', row }))
    .concat({ key: 'history-all', kind: 'history-all', query: terms.join(' ') });
}

const projectRow = (v: NewTabProject): NewTabCandidate => ({ key: `project:${v.path}`, kind: 'project', path: v.path, name: v.name, ...(v.folder ? { folder: v.folder } : {}) });
const folderRow = (v: NewTabFolder): NewTabCandidate => ({ key: `folder:${v.id}`, kind: 'folder', id: v.id, name: v.name, inside: v.inside });

/** The things of Topics this text names, the most recently used first. */
function objectsNamed(text: string, index: NewTabIndex): { row: NewTabCandidate; exact: boolean }[] {
  const folded = fold(text);
  if (text.length > LOOKUP_MAX_CHARS || folded.length < 2) return [];
  const terms = folded.split(' ').map((t) => ` ${t}`);
  const names = (hay: string) => terms.every((t) => hay.includes(t));
  const whole = ` ${folded}`;
  const seenUrls = new Set<string>();
  const found: { row: NewTabCandidate; at: number; exact: boolean; agent?: string }[] = [];
  for (const { hay, at, value: v } of index.chats) {
    if (names(hay)) found.push({ at, exact: hay === whole, row: { key: `chat:${v.id}`, kind: 'chat', topicId: v.id, name: v.name, at: v.at, projectPath: v.projectPath } });
  }
  for (const { hay, at, value: v } of index.projects) {
    if (names(hay)) found.push({ at, exact: hay === whole, row: projectRow(v) });
  }
  for (const { hay, at, value: v } of index.folders) {
    if (names(hay)) found.push({ at, exact: hay === whole, row: folderRow(v) });
  }
  for (const { hay, at, value: v } of index.tabs) {
    if (!names(hay)) continue;
    seenUrls.add(v.url);
    found.push({ at, exact: false, row: { key: `tab:${v.paneId}`, kind: 'tab', paneId: v.paneId, name: v.title || bareUrl(v.url), url: v.url } });
  }
  for (const { hay, at, value: v } of index.visits) {
    if (seenUrls.has(v.url) || !names(hay)) continue;
    seenUrls.add(v.url);
    found.push({ at, exact: false, agent: v.agent, row: { key: `url:${v.url}`, kind: 'url', url: v.url, name: v.title || bareUrl(v.url), at: v.at, favicon: v.favicon, agent: v.agent } });
  }
  // What an agent opened comes after everything the person did.
  return found.sort((a, b) => Number(!!a.agent) - Number(!!b.agent) || b.at - a.at || a.row.key.localeCompare(b.row.key));
}

/** Rows the text has already decided, then two of the things it also names. */
function withLead(lead: NewTabCandidate[], text: string, index: NewTabIndex): NewTabCandidate[] {
  return [...lead, ...objectsNamed(text, index).slice(0, 2).map((o) => o.row)];
}

/**
 * One or two words that name something go there; a sentence goes to the chat,
 * and only a thing called exactly like it comes before.
 */
function objectsAndChat(text: string, index: NewTabIndex): NewTabCandidate[] {
  const ask = askRow(text, 'text');
  const short = text.split(/\s+/).length <= 2 && !text.endsWith('?');
  const objects = objectsNamed(text, index);
  const first = text.endsWith('?') ? undefined : objects.find((o) => short || o.exact);
  if (!first && !short) return [ask];
  const rest = objects.filter((o) => o !== first).slice(0, OTHER_OBJECTS_MAX).map((o) => o.row);
  // The first project named keeps a row even behind many chats.
  const project = objects.find((o) => o.row.kind === 'project');
  if (project && project !== first && !rest.includes(project.row)) rest.splice(OTHER_OBJECTS_MAX - 1, 1, project.row);
  const files = short ? filesContaining(text, index, OTHER_OBJECTS_MAX - rest.length) : [];
  // Something done by name is named too: alone, it is what Enter does.
  const actions = short ? actionsNamed(text, index, 'label').slice(0, 2) : [];
  const lead = first?.row ?? (text.endsWith('?') ? undefined : actions.shift());
  return [...(lead ? [lead] : []), ask, ...rest, ...actions, ...files, ...(short ? [webRow(text)] : [])];
}

function actionsNamed(text: string, index: NewTabIndex, where: 'label' | 'hay'): NewTabCandidate[] {
  const terms = fold(text).split(' ').filter(Boolean).map((t) => ` ${t}`);
  if (terms.length === 0 || terms.join('').length < 3) return [];
  return index.actions.filter((a) => terms.every((t) => a[where].includes(t))).map((a) => ({ key: `action:${a.id}`, kind: 'action', id: a.id }));
}

// ── The wide list, over the page (⌘K) ───────────────────────────────────────

export type WideGroupId = 'chats' | 'projects' | 'actions' | 'files' | 'history';
const WIDE_MAX: Record<WideGroupId, number> = { chats: 50, projects: 20, actions: 20, files: 20, history: 40 };

/** Everything else the text names, by kind, below the rows of `newTabCandidates`
 *  (`shown`): the same rows, only more of them. */
export function wideResults(rawText: string, index: NewTabIndex, shown: ReadonlySet<string>): { id: WideGroupId; rows: NewTabCandidate[] }[] {
  const text = rawText.trim();
  if (!text || isLongText(text)) return [];
  const objects = objectsNamed(text, index).map((o) => o.row);
  // A page already proposed by its name is not proposed again as a command.
  const opens = new Set(index.sources.actions.filter((a) => a.place && shown.has(`place:${a.place}`)).map((a) => `action:${a.id}`));
  const groups: Record<WideGroupId, NewTabCandidate[]> = {
    chats: objects.filter((r) => r.kind === 'chat'),
    projects: objects.filter((r) => r.kind === 'project' || r.kind === 'folder'),
    actions: actionsNamed(text, index, 'hay').filter((r) => !opens.has(r.key)),
    files: filesContaining(text, index, WIDE_MAX.files),
    history: findHistoryRows(index.sources.history, { query: text }).map((row): NewTabCandidate => ({ key: `history:${row.id}`, kind: 'history', row })),
  };
  return (Object.keys(groups) as WideGroupId[])
    .map((id) => ({ id, rows: groups[id].filter((r) => !shown.has(r.key)).slice(0, WIDE_MAX[id]) }))
    .filter((g) => g.rows.length > 0);
}

/** ⌘P: the files of the projects at hand, by name. */
export function openFileCandidates(rawText: string, roots: readonly { root: string; files: readonly string[] }[], own: string | undefined, limit = 40): NewTabCandidate[] {
  const text = rawText.trim();
  if (!text) return [];
  return roots.flatMap(({ root, files }) => rankPaths(files, text, limit).map((path): NewTabCandidate => (
    { key: `file:${root === own ? '' : root}:${path}`, kind: 'file', path, ...(root === own ? {} : { root }) })));
}

/** ⇧⌘P: the projects alone, all of them before a letter is typed. */
export function projectCandidates(rawText: string, index: NewTabIndex): NewTabCandidate[] {
  const terms = fold(rawText).split(' ').filter(Boolean);
  // A folder is found by its name: before anything is typed the list is the projects alone.
  const folders = terms.length === 0 ? [] : index.folders.filter(({ hay }) => terms.every((t) => hay.includes(t))).map(({ value }) => folderRow(value));
  return [...folders, ...index.projects
    .filter(({ hay, value }) => terms.every((t) => hay.includes(t) || fold(value.path).includes(t)))
    .map(({ value: v }) => projectRow(v))];
}

/** The projects by name, and the one that does not exist yet: first when nothing
 *  else is called like that, last when something is, absent on the same name. */
export function projectRows(rawText: string, index: NewTabIndex): NewTabCandidate[] {
  const name = rawText.trim();
  const found = projectCandidates(name, index);
  const taken = index.sources.projects.some((p) => p.name.toLowerCase() === name.toLowerCase());
  return !name || taken || /[\n/\\]/.test(name) ? found : [...found, { key: 'create-project', kind: 'create-project', name }];
}

/** «Create a file»: the text is its name, whatever it looks like. */
export function newFileCandidates(rawText: string, index: NewTabIndex): NewTabCandidate[] {
  const typed = rawText.trim();
  if (!typed || typed.startsWith('/') || typed.split('/').includes('..') || /[\\\n]/.test(typed)) return [];
  const path = extensionOf(typed) ? typed : `${typed}.md`;
  const there = filesNamed(path, index).filter((f) => f.toLowerCase() === path.toLowerCase());
  return there.length > 0 ? [{ key: `file:${there[0]}`, kind: 'file', path: there[0] }] : [{ key: 'create-file', kind: 'create-file', path }];
}

/** A tab that can only be a web page: an address, a search, what was seen. */
export function webOnlyRows(rawText: string, index: NewTabIndex): NewTabCandidate[] {
  const text = rawText.trim();
  if (!text) return [];
  if (isAddress(text)) return [urlRow(text), ...seenUnder(text, index)];
  const seen = objectsNamed(text, index).map((o) => o.row).filter((r) => r.kind === 'tab' || r.kind === 'url');
  return [webRow(text), ...seen.slice(0, ROWS_MAX - 1)];
}

/**
 * The rows on screen when a late list lands for a text already typed. Those
 * shown keep their place, so the highlighted one never changes under the
 * fingers; what arrived goes below.
 */
export function mergeLateRows(shown: readonly NewTabCandidate[], next: readonly NewTabCandidate[], max = ROWS_MAX): NewTabCandidate[] {
  const fresh = new Map(next.map((r) => [r.key, r]));
  const kept = shown.map((r) => fresh.get(r.key) ?? r);
  const have = new Set(kept.map((r) => r.key));
  return [...kept, ...next.filter((r) => !have.has(r.key))].slice(0, Math.max(max, kept.length));
}

/** The file name for a note, from its first line. */
export function slugNewTabNoteName(text: string, maxLen = 40): string {
  const first = text.split('\n', 1)[0] ?? '';
  const slug = first
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  return slug || 'nota';
}
