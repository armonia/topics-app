/**
 * WHAT A TOOL CALL DOES, for the person watching: one catalogue for every
 * surface that says it (the turn's row, a command's row, the strip of the
 * agents, the column, the card, the phone). It gives a `doing.*` key and its
 * object, never a sentence: the words are in the client's catalogues, and a
 * tool's own name with its underscores is never one of them.
 *
 * Three sources, in this order:
 *  - what the model itself wrote the call is for (`intent`, or the
 *    `description` Claude Code's Bash already carries);
 *  - the table below for a tool, `readShell` for a command: no model, no wait;
 *  - for a third-party tool nobody knows, its name made readable and
 *    `guessed: true`: the client may then ask the cheap model ONCE per tool
 *    name (cached on the server) and pass the answer back in as `learned`.
 */
import { classifyToolAction, isCommandCall } from './agent-action';
import { fileName, folderName, short, type Act } from './shell-act';
import { readShell } from './shell-reading';

export type ToolCategory = 'read' | 'write' | 'search' | 'network' | 'browser' | 'shell' | 'other';

export interface Doing extends Act {
  category: ToolCategory;
  /** The second thing a command does. */
  then?: Act;
  /** The machine a command runs on. */
  host?: string;
  /** It keeps running after the call: said in front of the sentence. */
  background?: boolean;
  /** The card it is about: the client names it by its title, never by this id. */
  card?: string;
  /** Words that are already a sentence: the model's own, or a name made readable. */
  text?: string;
  /** Only the readable name was available: the caller may ask the model once per tool name. */
  guessed?: boolean;
}

/** What the server learned about a tool name (`server/services/tool-phrase-fallback.ts`). */
export interface Phrase { text: string; category: ToolCategory }

type Args = Record<string, unknown>;
type Pick = (value: string) => string | undefined;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const first = (a: Args, keys: string): string | undefined => {
  for (const k of keys.split(' ')) { const v = str(a[k]); if (v) return v; }
  return undefined;
};
const host: Pick = (url) => /^(?:https?:\/\/)?(?:www\.)?([^/:?#]+)/.exec(url)?.[1];

/** `[key, category, argument names, how the argument is read]`; the `…Some` key says it with no object. */
type Entry = readonly [key: string, category: ToolCategory, keys?: string, pick?: Pick];

const FILE_KEYS = 'file_path path notebook_path filePath';
const READ: Entry = ['read', 'read', FILE_KEYS, fileName];
const WRITE: Entry = ['write', 'write', FILE_KEYS, fileName];
const EDIT: Entry = ['edit', 'write', FILE_KEYS, fileName];
const WEB: Entry = ['web.search', 'search', 'query q objective'];
const PAGE_OPEN: Entry = ['page.open', 'browser', 'name url', (v) => (/^https?:/.test(v) ? host(v) : /^[/~]/.test(v) ? fileName(v) : v)];
const PAGE_READ: Entry = ['page.read', 'browser'];
const PAGE_CHECK: Entry = ['page.check', 'browser'];
const PAGE_TABS: Entry = ['page.tabs', 'browser'];
const AGENT: Entry = ['agent.start', 'other', 'name description subagent_type'];
const QUESTION: Entry = ['ask', 'other'];

/** Names are folded (lower case, no `_`, `-`, `.`): every provider spells the same tool its own way. */
const TOOLS: Record<string, Entry> = {
  read: READ, readfile: READ, view: READ, viewfile: READ, notebookread: READ,
  write: WRITE, writefile: WRITE, createfile: WRITE,
  edit: EDIT, editfile: EDIT, multiedit: EDIT, applypatch: EDIT, strreplace: EDIT, notebookedit: EDIT, filechange: EDIT,
  glob: ['find', 'search', 'pattern'], findfiles: ['find', 'search', 'pattern'],
  ls: ['list', 'read', 'path', folderName], listdir: ['list', 'read', 'path', folderName], listdirectory: ['list', 'read', 'path', folderName],
  webfetch: ['web.read', 'network', 'url', host], fetch: ['web.read', 'network', 'url', host], fetchurl: ['web.read', 'network', 'url', host],
  websearch: WEB, search: WEB, websearchexa: WEB, websearchadvancedexa: WEB,
  toolsearch: ['tools', 'search'], skill: ['skill', 'read', 'name skill'],
  task: AGENT, agent: AGENT, spawnagent: AGENT,
  sendtoagent: ['agent.write', 'other'], readagent: ['agent.read', 'read'], stopagent: ['agent.stop', 'other'], listagents: ['agent.list', 'read'], waitforagent: ['wait.agent', 'other'],
  gettask: ['card.read', 'read'], listtasks: ['card.list', 'read'], createtask: ['card.create', 'write', 'text title'], updatetask: ['card.update', 'write'], commenttask: ['card.comment', 'write'],
  taskget: ['card.read', 'read'], handcardtoperson: ['card.hand', 'write'], labeltask: ['card.label', 'write'], bigcard: ['card.plan', 'write'],
  listglobaltasks: ['card.list', 'read'], getglobaltask: ['card.read', 'read'], createglobaltask: ['card.create', 'write', 'text title'], updateglobaltask: ['card.update', 'write'], commentglobaltask: ['card.comment', 'write'], reviewtask: ['card.review', 'write'],
  boardtasks: ['card.list', 'read'], boardstatus: ['card.read', 'read'], boarddescribe: ['card.read', 'read'], boardcreate: ['card.create', 'write', 'text title'], boardcomment: ['card.comment', 'write'], boardreview: ['card.review', 'write'], boardland: ['card.land', 'write'],
  getgoal: ['goal.read', 'read'], setgoal: ['goal.set', 'write'], closegoal: ['goal.close', 'write'], updategoalsteps: ['goal.step', 'write'], todowrite: ['goal.step', 'write'], updateplan: ['goal.step', 'write'],
  askuserquestion: QUESTION, askuser: QUESTION, requestuserinput: QUESTION, exitplanmode: QUESTION,
  askopenquestion: ['ask.open', 'other'], withdrawopenquestion: ['ask.withdraw', 'other'], declareclosestate: ['close.declare', 'other'],
  waitforcondition: ['wait.condition', 'other', 'reason'], waitforpr: ['wait.pr', 'other', 'number pr'], waitforprocess: ['wait.process', 'other'],
  listprocesses: ['process.list', 'shell'], readprocessoutput: ['process.read', 'shell'], bashoutput: ['process.read', 'shell'], stopprocess: ['process.stop', 'shell'], killshell: ['process.stop', 'shell'], killbash: ['process.stop', 'shell'],
  readchatmessages: ['chat.read', 'read'], sendchatmessage: ['chat.send', 'write'], movechat: ['chat.move', 'write'], movesessiontoproject: ['chat.move', 'write'], switchtopic: ['chat.switch', 'other'], newtopic: ['chat.new', 'write', 'title name'],
  openproject: ['project.open', 'read', 'ref name', fileName], createproject: ['project.create', 'write', 'name'],
  sendmail: ['mail.send', 'network'], searchmail: ['mail.search', 'search', 'query'], readmail: ['mail.read', 'read'], waitformail: ['wait.mail', 'other'], cancelmailwait: ['wait.stop', 'other'],
  waitforlocal: ['wait.condition', 'other', 'reason'], cancellocalwait: ['wait.stop', 'other'], approvalprompt: ['ask.permission', 'other'], showview: ['view', 'other', 'title name'], googlecall: ['google', 'network'],
  createscheduledjob: ['job.create', 'write', 'name'], listscheduledjobs: ['job.list', 'read'], deletescheduledjob: ['job.delete', 'write'], runscheduledjob: ['job.run', 'write'], pausescheduledjob: ['job.pause', 'write'],
  gatewaylist: ['tools.list', 'read'], gatewaymount: ['tools.mount', 'other'], gatewayunmount: ['tools.unmount', 'other'],
  openbrowserpane: PAGE_OPEN, closebrowserpane: ['page.close', 'browser'],
  browseract: ['page.act', 'browser'], browsereval: ['page.script', 'browser'], browserscreenshot: ['page.shot', 'browser'],
  browserobserve: PAGE_READ, browsergettext: PAGE_READ, browserreadscreen: PAGE_READ,
  browserverify: PAGE_CHECK, browserconsole: PAGE_CHECK, browsernetwork: PAGE_CHECK, browserstatus: PAGE_CHECK,
  browserlisttabs: PAGE_TABS, browserfocustab: PAGE_TABS, resolvetab: PAGE_TABS,
  browseropen: PAGE_OPEN, browsernavigate: PAGE_OPEN, browserextract: PAGE_READ, browserpoint: ['page.point', 'browser'], browserupload: ['page.upload', 'browser'],
  browsersavestate: ['page.saveLogin', 'browser'], browserloadstate: ['page.loadLogin', 'browser'], browserimportchrome: ['page.import', 'browser'],
  requestlogin: ['page.login', 'browser'], importchrome: ['page.import', 'browser'], phonetest: ['phone', 'browser'],
};
/** Keys with no `…Some` twin: they never have an object. */
const WHOLE = new Set(Object.values(TOOLS).filter((e) => !e[2]).map((e) => e[0]));

const SHELLS = new Set(['bash', 'shell', 'exec', 'execcommand', 'commandexecution', 'localshell', 'localshellcall', 'runcommand', 'runscript', 'runterminalcmd', 'terminal', 'powershell', 'monitor']);
const IN_BACKGROUND = new Set(['runcommand', 'runscript', 'monitor']);
const SEARCHES = new Set(['grep', 'grepsearch', 'searchfiles', 'codebasesearch', 'filesearch']);

const fold = (s: string): string => s.toLowerCase().replace(/[\s_.-]/g, '');
/** `mcp__topics__get_task`, `tool.get_task`, `get_task` are one tool. */
export function bareToolName(name: string): string {
  const parts = name.trim().replace(/^tool[.:]/i, '').split('__').filter(Boolean);
  return parts[parts.length - 1] ?? name;
}

function shellDoing(command: string | undefined, a: Args, background: boolean): Doing {
  const said = str(a.intent) ?? str(a.description);
  const base = { category: 'shell' as const, ...(background ? { background } : {}) };
  if (said) return { ...base, key: 'command', text: short(said) };
  const act = command ? readShell(command) : null;
  return { ...base, ...(act ?? { key: 'command' }) };
}

/** The step in progress of a plan, whichever way it is spelled. */
function activeStep(a: Args): string | undefined {
  let steps = a.steps ?? a.todos ?? a.plan;
  if (typeof steps === 'string') { try { steps = JSON.parse(steps); } catch { return undefined; } }
  if (!Array.isArray(steps)) return undefined;
  const active = steps.find((s: Args) => s && typeof s === 'object' && s.status === 'in_progress') as Args | undefined;
  return active && first(active, 'activeForm content step text');
}

const CATEGORY: Partial<Record<ReturnType<typeof classifyToolAction>, ToolCategory>> = {
  read: 'read', edit: 'write', run: 'shell', web: 'network', browse: 'browser',
};

/** `send_mail` reads "Send mail", `getFileInfo` "Get file info": not a sentence, but words. */
function humanize(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

/** What the call named `rawName` with these arguments does. PURE. */
export function toolPhrase(rawName: string, args: Args | undefined, learned?: Phrase | null): Doing {
  const a = args ?? {};
  if (isCommandCall(rawName, a)) return shellDoing(str(a.command), a, false);
  const bare = bareToolName(rawName);
  const tool = fold(bare);
  if (SHELLS.has(tool)) return shellDoing(first(a, 'command cmd script'), a, IN_BACKGROUND.has(tool) || a.run_in_background === true);
  if (SEARCHES.has(tool)) {
    const what = first(a, 'pattern query');
    const place = first(a, 'path');
    const where = place && (/\.\w{1,6}$/.test(place) ? fileName(place) : folderName(place));
    return { key: what ? (where ? 'searchIn' : 'search') : 'searchSome', category: 'search', ...(what ? { what: short(what) } : {}), ...(what && where ? { where } : {}) };
  }
  const entry = TOOLS[tool];
  if (entry) {
    const [key, category, keys, pick] = entry;
    if (key.startsWith('card.')) {
      const title = keys && first(a, keys);
      const card = first(a, 'task_id taskId id');
      return { key, category, ...(title ? { what: short(title) } : {}), ...(card && !title ? { card } : {}) };
    }
    if (key === 'goal.step') { const step = activeStep(a); return step ? { key, what: short(step), category } : { key: 'goal.steps', category }; }
    if (!keys) return { key, category };
    // A patch names its files inside its own text.
    const raw = first(a, keys) ?? (tool === 'applypatch' ? /\*\*\* (?:Update|Add|Delete) File: (\S+)/.exec(first(a, 'patch input') ?? '')?.[1] : undefined) ?? (typeof a.number === 'number' ? String(a.number) : undefined);
    const what = raw && (pick ? pick(raw) : raw);
    return what ? { key, what: short(what), category } : { key: WHOLE.has(key) ? key : `${key}Some`, category };
  }
  if (learned) return { key: 'tool', text: learned.text, category: learned.category };
  // A lookup says so in its own name, whatever server it comes from.
  const lookup = /search|find|lookup|query|resolve/i.test(bare) ? 'search' : /^(get|list|read|show|describe)[_-]|[_-](get|list|read|show)$/i.test(bare) ? 'read' : undefined;
  return { key: 'tool', text: humanize(bare), category: lookup ?? CATEGORY[classifyToolAction(rawName)] ?? 'other', guessed: true };
}
