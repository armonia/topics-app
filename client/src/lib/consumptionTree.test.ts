/**
 * The rows of the consumption tree over several readings: what moves and what
 * must not while somebody reads.
 *
 * @covers USAGE-38
 */
import { describe, expect, test } from 'bun:test';
import type { ConsumptionNode, ConsumptionNodeKind } from '../../../shared/consumption-tree';
import { emptyTree, memoryPastTotal, moveInTree, stopTarget, treeMem, treePct, treeReducer, treeRows, treeStatus, treeTitle, type TreeState } from './consumptionTree';

type Extra = Partial<Omit<ConsumptionNode, 'id' | 'kind'>>;
const node = (id: string, kind: ConsumptionNodeKind, cpuPct: number | null, extra: Extra = {}): ConsumptionNode => ({
  id, kind, title: id, cpuPct, memMB: 10, startedAt: null, state: null, reason: null, quotaPct: null, elsewhere: null, count: null, open: null, children: [], ...extra,
});
const chat = (id: string, cpu: number | null, extra: Extra = {}) => node(id, 'chat', cpu, { state: 'working', ...extra });
const still = (id: string, cpu: number | null, extra: Extra = {}) => chat(id, cpu, { state: 'idle', ...extra });
const SERVICE = [node('server', 'process', 3), node('service:ended', 'ended', 16, { title: null })];
const machine = (sessions: ConsumptionNode[], service = SERVICE, projects: ConsumptionNode[] = []) =>
  node('machine', 'machine', 80, { children: [
    node('topics', 'topics', 50, { children: [node('project:acme', 'project', 30, { children: sessions }), node('service', 'service', 19, { title: null, children: service }), ...projects] }),
    node('other', 'other', 15, { children: [node('program:x', 'program', 15)] }),
    node('unattributed', 'unattributed', 15, { title: null }),
  ] });

const read = (s: TreeState, root: ConsumptionNode | null) => treeReducer(s, { type: 'read', root });
const hold = (s: TreeState, held: boolean) => treeReducer(s, { type: 'hold', held });
const toggle = (s: TreeState, id: string) => treeReducer(s, { type: 'toggle', id });
const ids = (s: TreeState) => treeRows(s).map((r) => r.node.id);
const under = (s: TreeState, parent: string) => treeRows(s).filter((r) => r.parent?.id === parent).map((r) => r.node.id);
const inProject = (s: TreeState) => under(s, 'project:acme');
const row = (s: TreeState, id: string) => treeRows(s).find((r) => r.node.id === id)!;
const tr = (key: string, vars?: Record<string, string | number>) => (vars ? `${key} ${JSON.stringify(vars)}` : key);

describe('the order while somebody reads', () => {
  const first = machine([chat('a', 10), chat('b', 5), chat('c', 2)]);
  const second = machine([chat('a', 1), chat('b', 5), chat('c', 20)]);

  test('the figures move and the rows do not; the reader leaves and the heaviest is on top', () => {
    let s = hold(read(emptyTree(), first), true);
    const before = ids(s);
    s = read(s, second);
    expect(ids(s)).toEqual(before);
    expect(row(s, 'c').node.cpuPct).toBe(20);
    s = hold(s, false);
    expect(inProject(s)).toEqual(['c', 'b', 'a']);
  });

  test('Topics, the rest and what nobody claims keep their places whatever they weigh', () => {
    const root = machine([chat('a', 10)]);
    root.children.reverse();
    root.children.find((c) => c.id === 'other')!.cpuPct = 99;
    expect(under(read(emptyTree(), root), 'machine')).toEqual(['topics', 'other', 'unattributed']);
  });

  test('nobody reading: every reading sorts again', () => {
    expect(inProject(read(read(emptyTree(), first), second))).toEqual(['c', 'b', 'a']);
  });

  test('a row gone light stays where it was, and one born enters at the end', () => {
    let s = hold(read(emptyTree(), first), true);
    s = read(s, machine([chat('new', 40), chat('a', 0), chat('b', 0.1), chat('c', 2)]));
    expect(inProject(s)).toEqual(['a', 'b', 'c', 'new']);
  });

  test('a row that ended stays without its figures as long as the reader does', () => {
    let s = hold(read(emptyTree(), first), true);
    s = read(s, machine([chat('b', 5), chat('c', 2)]));
    s = read(s, machine([chat('b', 6), chat('c', 2)]));
    expect(inProject(s)).toEqual(['a', 'b', 'c']);
    expect(row(s, 'a')).toMatchObject({ gone: true, open: null, node: { title: 'a', cpuPct: null, memMB: null } });
    expect(treeStatus(row(s, 'a'))?.key).toBe('consumption.state.gone');
    expect(stopTarget(row(s, 'a').node)).toBeNull();
    expect(inProject(hold(s, false))).toEqual(['b', 'c']);
  });

  test('what the reader opened stays open across readings and after leaving', () => {
    const withKids = (cpu: number) => machine([chat('a', cpu, { children: [node('cmd', 'command', cpu)] }), chat('b', 5)]);
    let s = read(emptyTree(), withKids(10));
    expect(ids(s)).not.toContain('cmd');
    s = toggle(hold(s, true), 'a');
    s = hold(read(s, withKids(1)), false);
    expect(ids(s)).toContain('cmd');
  });
});

describe('what is gathered and what never is', () => {
  test('the light rows become one with their sum; who waits for a person or stands in line keeps its row', () => {
    const s = read(emptyTree(), machine([
      chat('heavy', 9), still('l1', 0.1), still('l2', 0.2), still('l3', null),
      chat('asks', 0, { state: 'waiting' }), chat('line', 0, { state: 'queued', reason: { code: 'check-slot', position: 2 } }),
    ]));
    expect(inProject(s)).toEqual(['heavy', 'asks', 'line', 'project:acme:light']);
    const light = row(s, 'project:acme:light');
    expect(light.node.cpuPct).toBeCloseTo(0.3);
    expect(light.node.count).toBe(3);
    expect(treeTitle(tr, light)).toBe('consumption.kind.lightSessions {"n":3}');
    expect(under(toggle(s, 'project:acme:light'), 'project:acme:light')).toEqual(['l2', 'l1', 'l3']);
  });

  test('a session at work or with agents at work is never gathered, however light, nor is its project; quota already spent is not work', () => {
    const agent = (state: 'working' | 'idle') => ({ children: [node(`sub-${state}`, 'subagent', 0, { state })] });
    const channel = node('dance', 'channel', 0, { title: '#🟢-dance-room', state: 'working', ...agent('working') });
    const s = read(emptyTree(), machine([
      chat('heavy', 9), channel, chat('busy', 0), still('spent', 0, { quotaPct: 0.9 }), still('l2', 0, agent('idle')),
    ], SERVICE, [
      node('p1', 'project', 0, { children: [still('far-agents', 0, { children: [node('sub-far', 'subagent', 0, { state: 'working', elsewhere: 'cloud' })] })] }),
      node('p2', 'project', 0, { children: [still('x', 0, { quotaPct: 0.1 })] }), node('p3', 'project', 0, { children: [still('y', 0)] }),
    ]));
    expect(inProject(s)).toEqual(['heavy', 'busy', 'dance', 'project:acme:light']);
    expect(row(s, 'project:acme:light').node.count).toBe(2);
    expect(treeStatus(row(s, 'dance'))).toMatchObject({ look: 'agents', vars: { n: 1 } });
    expect(treeTitle(tr, row(s, 'dance'))).toBe('dance-room');
    expect(ids(s)).toContain('far-agents');
    expect(row(s, 'topics:light').node.count).toBe(2);
  });

  test('a row whose content is all light shows it as it is', () => {
    const s = toggle(read(emptyTree(), machine([chat('a', 0.2, { children: [node('cmd', 'command', 0.1), node('slice', 'share', 0.1)] }), chat('b', 9)])), 'a');
    expect(under(s, 'a')).toEqual(['cmd', 'slice']);
  });

  test('one light row alone is itself, and a branch gathers nothing', () => {
    expect(inProject(read(emptyTree(), machine([chat('a', 9), chat('l', 0)])))).toEqual(['a', 'l']);
    const branch = read(emptyTree(true), chat('a', 0.3, { children: [node('x', 'process', 0.1), node('y', 'process', 0.2)] }));
    expect(ids(branch)).toEqual(['a', 'y', 'x']);
  });

  test('a project whose only news is a chat that waits is not gathered', () => {
    const quiet = (id: string, state: 'waiting' | 'idle') => node(id, 'project', 0, { children: [chat(`${id}-chat`, 0, { state })] });
    const s = read(emptyTree(), machine([chat('a', 9)], SERVICE, [quiet('p1', 'idle'), quiet('p2', 'idle'), quiet('p3', 'waiting')]));
    expect(ids(s)).toContain('p3-chat');
    expect(ids(s)).not.toContain('p1');
    expect(treeTitle(tr, row(s, 'topics:light'))).toBe('consumption.kind.lightProjects {"n":2}');
  });

  test('what nobody claims and the ended commands of no known chat are always there, empty when not measured', () => {
    const s = read(emptyTree(), machine([chat('a', 9)], [node('server', 'process', 3)]));
    expect(row(s, 'service:ended').node.cpuPct).toBeNull();
    expect(treeTitle(tr, row(s, 'service:ended'))).toBe('consumption.kind.endedNobody');
    expect(ids(s).at(-1)).toBe('unattributed');
  });

  test('rows heavier than the memory in use say by how much, and what nobody claims is blank, not zero', () => {
    const fits = machine([chat('a', 9)]);
    fits.memMB = 30;
    expect(memoryPastTotal(fits)).toBeNull();
    const past = { ...fits, memMB: 15 };
    expect(memoryPastTotal(past)).toBe(5);
    const s = read(emptyTree(), past);
    expect(memoryPastTotal(s.root)).toBe(5);
    expect(row(s, 'unattributed').node.memMB).toBeNull();
    expect(memoryPastTotal(chat('a', 9))).toBeNull();
  });

  test('work left running with no chat keeps a row of its own beside the gathered ones, and cannot be stopped', () => {
    const left = node('detached:acme', 'detached', 0.1, { title: null, state: 'working', children: [node('cmd', 'command', 0.1)] });
    const s = read(emptyTree(), machine([chat('a', 9), left, still('l1', 0), still('l2', 0)]));
    expect(inProject(s)).toEqual(['a', 'detached:acme', 'project:acme:light']);
    expect(treeTitle(tr, row(s, 'detached:acme'))).toBe('consumption.kind.detached {"n":0}');
    expect(treeStatus(row(s, 'detached:acme'))).toEqual({ look: 'orphan', key: 'consumption.state.detached' });
    expect(stopTarget(left)).toBeNull();
  });

  test('the services a project keeps running are named as such: not Topics itself, not left behind, no row made up', () => {
    const kept = node('service:acme', 'service', 0.1, { title: null, state: 'working', children: [node('cmd', 'command', 0.1), node('cmd:ended', 'ended', 0, { title: null })] });
    const closed = read(emptyTree(), machine([chat('a', 9), kept, still('l1', 0), still('l2', 0)], [node('server', 'process', 3)]));
    expect(inProject(closed)).toEqual(['a', 'service:acme', 'project:acme:light']);
    expect(treeTitle(tr, row(closed, 'service:acme'))).toBe('consumption.kind.projectService');
    expect(treeStatus(row(closed, 'service:acme'))).toBeNull();
    expect(stopTarget(kept)).toBeNull();
    expect(under(closed, 'service:acme')).toEqual([]);

    const open = toggle(closed, 'service:acme');
    expect(under(open, 'service:acme')).toEqual(['cmd', 'cmd:ended']);
    expect(treeTitle(tr, row(open, 'cmd:ended'))).toBe('consumption.kind.ended');
    expect(treeTitle(tr, row(open, 'service'))).toBe('consumption.kind.service {"n":0}');
    expect(under(open, 'service')).toEqual(['server', 'service:ended']);
  });

  test('the ended commands of Topics are one row, however many of them the server sends', () => {
    const two = [node('server', 'process', 3), node('service:ended', 'ended', 4, { title: null }), node('service:finished', 'ended', 2, { title: null, memMB: null })];
    const s = read(emptyTree(), machine([chat('a', 9)], two));
    // Heaviest first, as everywhere.
    expect(under(s, 'service')).toEqual(['service:ended', 'server']);
    expect(row(s, 'service:ended').node.cpuPct).toBe(6);
    const only = read(emptyTree(), machine([chat('a', 9)], [node('server', 'process', 3), two[2]]));
    expect(under(only, 'service')).toEqual(['server', 'service:ended']);
  });

  test('the sessions elsewhere are the last row of Topics, counted and not summed', () => {
    const s = read(emptyTree(), machine([chat('a', 9), still('l1', 0), still('l2', 0), node('k', 'card', null, { elsewhere: 'cloud', state: 'working' })]));
    expect(under(s, 'topics')).toEqual(['project:acme', 'service', 'far']);
    expect(row(s, 'far').node).toMatchObject({ cpuPct: null, count: 1 });
    expect(inProject(s)).toEqual(['a', 'project:acme:light']);
  });
});

describe('the words', () => {
  const status = (n: ConsumptionNode) => treeStatus({ node: n, gone: false });

  test('a process at rest says nothing, a chat that waits says it, a chat with agents counts them', () => {
    expect(status(node('p', 'process', 0, { state: 'waiting' }))).toBeNull();
    expect(status(chat('c', 0, { state: 'waiting' }))?.key).toBe('consumption.state.waiting');
    const nested = node('s1', 'subagent', 1, { state: 'waiting', children: [node('s2', 'subagent', 1, { state: 'working' })] });
    expect(status(nested)?.key).toBe('consumption.state.working');
    expect(status(chat('c', 1, { children: [nested] }))).toMatchObject({ look: 'agents', vars: { n: 2 } });
  });

  test('a card in line for another machine says so, its project does not', () => {
    const card = node('k', 'card', null, { state: 'queued', reason: { code: 'node', position: 3 } });
    expect(status(card)).toEqual({ look: 'queue', key: 'consumption.state.queuedNode' });
    expect(status(node('p', 'project', null, { state: 'queued', reason: card.reason, children: [card] }))).toBeNull();
  });

  test('the automations work while one of them does', () => {
    expect(status(node('automations', 'automations', 3, { title: null, state: 'working' }))?.key).toBe('consumption.state.working');
    expect(status(node('automations', 'automations', 0, { title: null, state: 'waiting' }))).toBeNull();
  });

  test('a memory nobody read is blank, never 0 MB', () => {
    expect([null, 0, 0.2, 87.6, 2048].map(treeMem)).toEqual(['', '', '<1 MB', '88 MB', '2,0 GB']);
  });

  test('nothing measured is nothing written, and next to nothing is 0%', () => {
    expect([null, 0, 0.04, 3.2, 88.4].map(treePct)).toEqual(['', '0%', '0%', '3,2%', '88,4%']);
  });

  test('Stop is on a card with its board and on a turn of this machine', () => {
    const open = { sessionKey: 'topic:1' };
    expect(stopTarget(node('k', 'card', 1, { open: { cardId: 'k', boardId: 'b' } }))).toEqual({ kind: 'card', boardId: 'b', cardId: 'k' });
    expect(stopTarget(chat('c', 1, { open }))).toEqual({ kind: 'chat', sessionKey: 'topic:1' });
    expect(stopTarget(chat('c', 1, { state: 'idle', open }))).toBeNull();
    expect(stopTarget(chat('c', 1, { elsewhere: 'pc', open }))).toBeNull();
    expect(stopTarget(node('p', 'process', 1))).toBeNull();
  });
});

describe('the keys', () => {
  test('right opens then enters, left closes then goes up, home and end reach the ends', () => {
    const rows = treeRows(read(emptyTree(), machine([chat('a', 9, { children: [node('cmd', 'command', 9)] })])));
    expect(moveInTree(rows, 'a', 'ArrowRight')).toEqual({ toggle: 'a' });
    expect(moveInTree(rows, 'a', 'ArrowLeft')).toEqual({ to: 'project:acme' });
    expect(moveInTree(rows, 'project:acme', 'ArrowRight')).toEqual({ to: 'a' });
    expect(moveInTree(rows, 'project:acme', 'ArrowLeft')).toEqual({ toggle: 'project:acme' });
    expect(moveInTree(rows, 'machine', 'ArrowUp')).toBeNull();
    expect(moveInTree(rows, 'a', 'Home')).toEqual({ to: 'machine' });
    expect(moveInTree(rows, 'a', 'End')).toEqual({ to: 'unattributed' });
    expect(moveInTree(rows, 'unattributed', 'ArrowRight')).toBeNull();
  });
});
