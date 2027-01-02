/**
 * The consumption tree as rows: which are open, in what order, which are
 * gathered. The numbers are the server's (`GET /api/usage/consumption/tree`)
 * and nothing here changes them.
 *
 * THE ORDER STANDS STILL WHILE SOMEBODY READS. With the pointer, the focus or a
 * finger on the list a new reading moves the figures and never a row: who is
 * born enters at the end of its group, who ended stays, without figures, as
 * long as the reader does. Then the heaviest goes back to the top.
 */
import type { ConsumptionNode, ConsumptionNodeKind, ConsumptionTreeAnswer } from '../../../shared/consumption-tree';
import { formatMem } from './machineProcesses';
import { weightStatus, type ProjectWeight } from './projectWeight';

/** `far`: the sessions at work elsewhere, gathered. `light`: the rows that weigh next to nothing. */
export type TreeKind = ConsumptionNodeKind | 'far' | 'light';
export type TreeNode = Omit<ConsumptionNode, 'kind' | 'children'> & { kind: TreeKind; children: TreeNode[]; weight?: ProjectWeight };

/** Under this many points of the machine a row is gathered with the others like it. */
const LIGHT_POINTS = 0.25;
/** A chat with agents opens by itself from here. */
const OPEN_FROM_POINTS = 1;

const SESSIONS: ReadonlySet<TreeKind> = new Set(['card', 'chat', 'channel', 'terminal']);
export const isSession = (kind: TreeKind) => SESSIONS.has(kind);

interface Slot { shown: string[]; light: string[] }

export interface TreeState {
  root: TreeNode | null;
  held: boolean;
  /** Only a branch: nothing is gathered in it, it is short and it was asked for. */
  branch: boolean;
  nodes: ReadonlyMap<string, TreeNode>;
  slots: ReadonlyMap<string, Slot>;
  open: ReadonlyMap<string, boolean>;
  /** Ended while somebody was reading: the row they had, without its figures. */
  gone: ReadonlyMap<string, TreeNode>;
}

export type TreeAction =
  | { type: 'read'; root: ConsumptionNode | null }
  | { type: 'hold'; held: boolean }
  | { type: 'toggle'; id: string };

export const emptyTree = (branch = false): TreeState =>
  ({ root: null, held: false, branch, nodes: new Map(), slots: new Map(), open: new Map(), gone: new Map() });

const blank = (id: string, kind: TreeKind, extra: Partial<TreeNode> = {}): TreeNode => ({
  id, kind, title: null, cpuPct: null, memMB: null, startedAt: null, state: null, reason: null,
  quotaPct: null, elsewhere: null, count: null, open: null, children: [], ...extra,
});

const add = (values: Array<number | null>): number | null =>
  values.reduce<number | null>((sum, v) => (v === null ? sum : (sum ?? 0) + v), null);

/** Under this share of the total the two memory readings agree. */
const MEMORY_SLACK = 0.01;

/**
 * How many MB the rows of the machine go past its memory in use, or null when
 * they fit. A process counts its compressed pages at full size, the machine the
 * room they take (measured 25/12: 12.5 GB of them held in 5.5).
 */
export function memoryPastTotal(root: Pick<TreeNode, 'kind' | 'memMB' | 'children'> | null): number | null {
  if (root?.kind !== 'machine' || root.memMB === null) return null;
  // What nobody claims is the total less the others: it is not one of the rows that make it.
  const past = (add(root.children.map((c) => (c.kind === 'unattributed' ? null : c.memMB))) ?? 0) - root.memMB;
  return past > root.memMB * MEMORY_SLACK ? past : null;
}

/** Topics' own processes. The server gives the same kind to the services a project keeps running, under that project. */
export const isTopicsService = (n: Pick<TreeNode, 'id' | 'kind'> | null | undefined): boolean => n?.kind === 'service' && n.id === 'service';

/**
 * The commands over with no known chat as one row, there even with no figure. The
 * server sends two of them when both its sources have something, under one name.
 */
function oneEndedRow(children: ConsumptionNode[]): ConsumptionNode[] {
  const ended = children.filter((c) => c.kind === 'ended');
  const one = blank('service:ended', 'ended', { cpuPct: add(ended.map((c) => c.cpuPct)), memMB: add(ended.map((c) => c.memMB)) });
  return [...children.filter((c) => c.kind !== 'ended'), one as ConsumptionNode];
}

/**
 * The server's tree with the two rows the view always has. The sessions at work
 * on another machine are one row that counts for nothing here, and the commands
 * already over whose chat nobody knows keep their row when there is no figure.
 */
function withFixedRows(root: ConsumptionNode): TreeNode {
  const topics = root.kind === 'machine' ? root.children.find((c) => c.kind === 'topics') : undefined;
  if (!topics) return root;
  const far: TreeNode[] = [];
  const children = topics.children.flatMap((c): TreeNode[] => {
    if (c.kind === 'project') {
      far.push(...c.children.filter((s) => s.elsewhere !== null));
      const here = c.children.filter((s) => s.elsewhere === null);
      return here.length ? [{ ...c, children: here }] : [];
    }
    if (isTopicsService(c)) return [{ ...c, children: oneEndedRow(c.children) }];
    return [c];
  });
  if (far.length) children.push(blank('far', 'far', { count: far.length, children: far }));
  // Rows past the total leave nothing to subtract: what nobody claims was not measured, and 0 would say it is none.
  const past = memoryPastTotal(root) !== null;
  return { ...root, children: root.children.map((c) => (c === topics ? { ...c, children } : past && c.kind === 'unattributed' ? { ...c, memMB: null } : c)) };
}

const weight = (n: TreeNode) => (n.cpuPct ?? 0) * 1e9 + (n.memMB ?? 0);
const byWeight = (a: TreeNode, b: TreeNode) => weight(b) - weight(a) || a.id.localeCompare(b.id);

/** What has a place of its own whatever it weighs: Topics first, then the rest, then what nobody claims; the work elsewhere closes its list. */
const PLACES: Partial<Record<TreeKind, number>> = { topics: -1, unattributed: 1, far: 1 };
const place = (n: TreeNode) => PLACES[n.kind] ?? 0;

/** How many agents work for a session, its agents' own included. */
const agentsIn = (n: TreeNode): number =>
  n.children.reduce((sum, c) => (c.kind === 'subagent' ? sum + Number(c.state !== 'idle') + agentsIn(c) : sum), 0);

/**
 * Never gathered whatever it weighs, at any depth: it stands in line, or it is a
 * session at work, with agents at work, or waiting for a person. Its agents may
 * work in the cloud and weigh nothing here. Quota already spent is not work: a
 * chat at rest is gathered with it.
 */
const needsEyes = (n: TreeNode): boolean =>
  n.state === 'queued'
  || n.weight?.state === 'over'
  || (isSession(n.kind) && (n.state === 'waiting' || n.state === 'working' || agentsIn(n) > 0))
  || n.children.some(needsEyes);

const GATHERED: ReadonlySet<TreeKind> = new Set([...SESSIONS, 'project', 'subagent', 'command', 'process', 'share', 'program', 'more']);
const isLight = (n: TreeNode) => GATHERED.has(n.kind) && (n.cpuPct ?? 0) < LIGHT_POINTS && !needsEyes(n);

function opensByItself(n: TreeNode, isRoot: boolean): boolean {
  if (isRoot || n.kind === 'topics' || isTopicsService(n) || n.kind === 'project') return true;
  return isSession(n.kind) && (n.cpuPct ?? 0) >= OPEN_FROM_POINTS && n.children.some((c) => c.kind === 'subagent');
}

/** A group while it is read: everybody keeps the place they had, the newborn come after. */
function keepSlot(before: Slot, children: readonly TreeNode[]): Slot {
  const known = new Set([...before.shown, ...before.light]);
  const slot: Slot = { shown: [...before.shown], light: [...before.light] };
  for (const c of children) {
    if (known.has(c.id)) continue;
    (slot.light.length && isLight(c) ? slot.light : slot.shown).push(c.id);
  }
  return slot;
}

function sortSlot(n: TreeNode, branch: boolean): Slot {
  const sorted = [...n.children].sort((a, b) => place(a) - place(b) || byWeight(a, b));
  const light = branch ? [] : sorted.filter(isLight);
  // With nothing beside it, one gathered row would be all there is to see: opening it said «Others: 2».
  const gathered = new Set(light.length > 1 && light.length < sorted.length ? light.map((c) => c.id) : []);
  return { shown: sorted.filter((c) => !gathered.has(c.id)).map((c) => c.id), light: [...gathered] };
}

function arrange(state: TreeState, root: TreeNode | null): TreeState {
  const nodes = new Map<string, TreeNode>();
  const slots = new Map<string, Slot>();
  const open = new Map(state.open);
  const gone = new Map<string, TreeNode>();
  const walk = (n: TreeNode) => {
    nodes.set(n.id, n);
    const before = state.held ? state.slots.get(n.id) : undefined;
    if (!n.children.length && !before) return;
    if (!open.has(n.id)) open.set(n.id, opensByItself(n, n === root));
    const slot = before ? keepSlot(before, n.children) : sortSlot(n, state.branch);
    slots.set(n.id, slot);
    const here = new Set(n.children.map((c) => c.id));
    for (const id of [...slot.shown, ...slot.light]) {
      const last = here.has(id) ? undefined : state.gone.get(id) ?? state.nodes.get(id);
      if (last) gone.set(id, blank(id, last.kind, { title: last.title, count: last.count }));
    }
    n.children.forEach(walk);
  };
  if (root) walk(root);
  return { ...state, root, nodes, slots, open, gone };
}

export function treeReducer(state: TreeState, action: TreeAction): TreeState {
  if (action.type === 'read') return arrange(state, action.root && withFixedRows(action.root));
  if (action.type === 'hold') return action.held === state.held ? state : arrange({ ...state, held: action.held }, state.root);
  return { ...state, open: new Map(state.open).set(action.id, !state.open.get(action.id)) };
}

export interface TreeRow {
  node: TreeNode;
  level: number;
  /** null: nothing inside. */
  open: boolean | null;
  gone: boolean;
  parent: TreeNode | null;
  /** The branch of the machine the row belongs to: it picks the colour of its bar. */
  side: TreeKind;
  position: number;
  siblings: number;
}

function gather(parent: TreeNode, nodes: TreeNode[]): TreeNode {
  return blank(`${parent.id}:light`, 'light', {
    cpuPct: add(nodes.map((n) => n.cpuPct)), memMB: add(nodes.map((n) => n.memMB)),
    count: nodes.reduce((sum, n) => sum + (n.kind === 'more' ? n.count ?? 1 : 1), 0), children: nodes,
  });
}

/** The rows on screen, top to bottom. */
export function treeRows(state: TreeState): TreeRow[] {
  const rows: TreeRow[] = [];
  const list = (ids: readonly string[]) => ids.flatMap((id) => state.nodes.get(id) ?? state.gone.get(id) ?? []);
  const childrenOf = (node: TreeNode): TreeNode[] => {
    if (node.kind === 'light') return node.children;
    const slot = state.slots.get(node.id);
    if (!slot) return [];
    const shown = list(slot.shown);
    if (!slot.light.length) return shown;
    const far = shown.findIndex((n) => n.kind === 'far');
    const end = far < 0 ? shown.length : far;
    return [...shown.slice(0, end), gather(node, list(slot.light)), ...shown.slice(end)];
  };
  const push = (node: TreeNode, level: number, parent: TreeNode | null, side: TreeKind, position: number, siblings: number) => {
    const kids = childrenOf(node);
    const open = kids.length ? state.open.get(node.id) ?? false : null;
    rows.push({ node, level, open, parent, side, position, siblings, gone: state.gone.has(node.id) });
    if (open) kids.forEach((k, i) => push(k, level + 1, node, node.kind === 'machine' ? k.kind : side, i + 1, kids.length));
  };
  if (state.root) push(state.root, 0, null, state.root.kind, 1, 1);
  return rows;
}

export type TreeMove = { to: string } | { toggle: string } | null;

/** What a key does on a row, as in any tree: up and down move, right opens or enters, left closes or goes up. */
export function moveInTree(rows: readonly TreeRow[], id: string, key: string): TreeMove {
  const at = rows.findIndex((r) => r.node.id === id);
  const row = rows[at];
  if (!row) return null;
  const to = (r: TreeRow | undefined): TreeMove => (r ? { to: r.node.id } : null);
  switch (key) {
    case 'ArrowDown': return to(rows[at + 1]);
    case 'ArrowUp': return to(rows[at - 1]);
    case 'Home': return to(rows[0]);
    case 'End': return to(rows[rows.length - 1]);
    case 'ArrowRight': return row.open === null ? null : row.open ? to(rows[at + 1]) : { toggle: id };
    case 'ArrowLeft': return row.open ? { toggle: id } : row.parent ? { to: row.parent.id } : null;
    default: return null;
  }
}

export interface TreeStatus {
  look: 'working' | 'agents' | 'wait' | 'orphan' | 'queue' | 'far' | 'quiet' | 'over' | 'learning';
  key: string;
  vars?: Record<string, string | number>;
}

/** The word of a row. A process at rest says nothing: the server calls it waiting, and nobody is asked anything. */
export function treeStatus({ node: n, gone }: Pick<TreeRow, 'node' | 'gone'>): TreeStatus | null {
  if (gone) return { look: 'quiet', key: 'consumption.state.gone' };
  if (n.elsewhere) return { look: 'far', key: `consumption.state.${n.elsewhere}` };
  if (n.kind === 'far') return { look: 'quiet', key: 'consumption.state.notHere' };
  if (n.kind === 'unattributed') return { look: 'quiet', key: 'consumption.state.unattributed' };
  if (n.kind === 'ended') return { look: 'quiet', key: 'consumption.state.ended' };
  if (n.kind === 'detached') return { look: 'orphan', key: 'consumption.state.detached' };
  // The project of a card in line is not in line: the card says it.
  if (n.kind === 'project') return weightStatus(n.weight);
  if (n.state === 'queued') {
    if (n.reason?.code === 'node') return { look: 'queue', key: 'consumption.state.queuedNode' };
    if (n.reason?.code === 'memory') return { look: 'queue', key: 'consumption.state.queuedMemory' };
    return n.reason?.position ? { look: 'queue', key: 'consumption.state.queuedAt', vars: { n: n.reason.position } } : { look: 'queue', key: 'consumption.state.queued' };
  }
  if ((n.kind === 'subagent' && n.state && n.state !== 'idle') || (n.kind === 'automations' && n.state === 'working')) return { look: 'working', key: 'consumption.state.working' };
  if (!isSession(n.kind) || !n.state) return null;
  if (n.state === 'waiting') return { look: 'wait', key: 'consumption.state.waiting' };
  if (n.state === 'idle') return { look: 'quiet', key: 'consumption.state.idle' };
  const agents = agentsIn(n);
  if (agents) return { look: 'agents', key: agents === 1 ? 'consumption.state.agentsOne' : 'consumption.state.agentsMany', vars: { n: agents } };
  return { look: 'working', key: 'consumption.state.working' };
}

type Tr = (key: string, vars?: Record<string, string | number>) => string;

function lightTitle(n: TreeNode, parent: TreeNode | null): string {
  if (parent?.kind === 'topics') return 'consumption.kind.lightProjects';
  if (parent?.kind === 'project') return 'consumption.kind.lightSessions';
  return n.children.every((c) => c.kind === 'subagent') ? 'consumption.kind.lightAgents' : 'consumption.kind.light';
}

/** The row's icon already says #: the sign and the emoji of a channel's own name are left out. */
const channelTitle = (name: string) => name.replace(/^#?(?:\p{Extended_Pictographic}|\uFE0F|\u200D|\s)*-?\s*/u, '') || name;

/** The name of a row: the thing's own, or the word for what it is. */
export function treeTitle(tr: Tr, { node: n, parent }: Pick<TreeRow, 'node' | 'parent'>): string {
  if (n.kind === 'light') return tr(lightTitle(n, parent), { n: n.count ?? 0 });
  if (n.kind === 'share') return tr('consumption.kind.share', { what: tr(`consumption.root.${n.title}`), of: n.count ?? 1 });
  if (n.kind === 'ended') return tr(isTopicsService(parent) ? 'consumption.kind.endedNobody' : 'consumption.kind.ended');
  if (n.kind === 'service' && !isTopicsService(n)) return tr('consumption.kind.projectService');
  if (n.title === null) return tr(`consumption.kind.${n.kind}`, { n: n.count ?? 0 });
  if (n.kind === 'channel') return channelTitle(n.title);
  return n.kind === 'program' && (n.count ?? 1) > 1 ? tr('consumption.procsCount', { name: n.title, n: n.count ?? 1 }) : n.title;
}

/** Percent of the whole machine. Nothing measured, nothing written. */
export const treePct = (v: number | null): string => (v === null ? '' : v < 0.05 ? '0%' : `${(Math.round(v * 10) / 10).toFixed(1).replace('.', ',')}%`);

/** No process holds zero bytes: a zero is a size nobody read, and it is left blank like one. */
export const treeMem = (mb: number | null): string => (!mb ? '' : mb < 0.5 ? '<1 MB' : formatMem(mb));

/** What Stop acts on: a card through its board, a turn of this machine through its chat. */
export type StopTarget = { kind: 'card'; boardId: string; cardId: string } | { kind: 'chat'; sessionKey: string };

export function stopTarget(n: TreeNode): StopTarget | null {
  const { cardId, boardId, sessionKey } = n.open ?? {};
  if (n.kind === 'card') return cardId && boardId ? { kind: 'card', boardId, cardId } : null;
  const runs = (n.kind === 'chat' || n.kind === 'channel' || n.kind === 'subagent') && n.elsewhere === null && n.state !== null && n.state !== 'idle';
  return runs && sessionKey?.startsWith('topic:') ? { kind: 'chat', sessionKey } : null;
}

/** The answer, or null when it is not one: an older server has no such route. */
export function readTree(raw: unknown): ConsumptionTreeAnswer | null {
  if (typeof raw !== 'object' || raw === null || !('root' in raw) || !('windowS' in raw)) return null;
  return raw as ConsumptionTreeAnswer;
}
