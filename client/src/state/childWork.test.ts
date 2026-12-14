/**
 * @covers KANBAN-63
 * @covers SUBAGENT-16
 */
import { describe, expect, test } from 'bun:test';
import { agentsAtWorkText, indexChildren, shownChildState } from './childWork';
import { agentsAtWorkBreakdown, agentsAtWorkUnder } from '../../../shared/live-work';
import { t } from '../lib/i18n';
import type { ChildAgentRow } from '../../../shared/live-work';

const row = (id: string, state: ChildAgentRow['state']): ChildAgentRow => ({
  kind: 'agent', id, name: id, runtime: 'cli', state, preview: '', startedAt: '2026-11-15T10:00:00Z', parentTopicId: 'p1',
});

describe('indexChildren', () => {
  test('keys the children at work by id and leaves the ended ones out', () => {
    const m = indexChildren([row('a', 'working'), row('b', 'waiting'), row('c', 'ended')]);
    expect([...m.keys()]).toEqual(['a', 'b']);
  });
  test('no child at work is always the same empty map', () => {
    expect(indexChildren([])).toBe(indexChildren([row('c', 'ended')]));
  });
});

const kid = (id: string, parentTopicId: string, state: ChildAgentRow['state']): ChildAgentRow => ({
  kind: 'agent', id, name: id, runtime: 'topics', state, preview: '', startedAt: '2026-11-23T10:00:00Z', parentTopicId,
});

describe('agentsAtWorkUnder', () => {
  // The live case of 23/11: a sub-agent waiting on three children of its own, beside a sibling at work.
  const tree = [
    kid('zeno', 'root', 'awaiting'),
    kid('ci', 'root', 'working'),
    kid('abbonamenti', 'zeno', 'working'),
    kid('prenotazioni', 'zeno', 'working'),
    kid('e2e', 'zeno', 'working'),
    kid('gone', 'zeno', 'ended'),
  ];
  test('counts every descendant whose turn is open, at any depth, and not the one that only waits', () => {
    expect(agentsAtWorkUnder(tree, 'root')).toBe(4);
    expect(agentsAtWorkUnder(tree, 'zeno')).toBe(3);
    expect(agentsAtWorkUnder(tree, 'ci')).toBe(0);
  });
  test('a cycle in bad data is visited once', () => {
    expect(agentsAtWorkUnder([kid('a', 'b', 'working'), kid('b', 'a', 'working')], 'a')).toBe(1);
  });
});

describe('shownChildState', () => {
  test('a child that waits on agents at work is drawn at work', () => {
    expect(shownChildState('awaiting', 3, [])).toBe('working');
  });
  test('a child that waits on a command of its own is drawn at work', () => {
    expect(shownChildState('awaiting', 0, [{ kind: 'command' }])).toBe('working');
  });
  test('with nothing running it stays a clock: an owed result, a wake or a recurring cron is not work (18/11)', () => {
    expect(shownChildState('awaiting', 0, [{ kind: 'subagent' }, { kind: 'wake' }, { kind: 'cron', recurring: true }])).toBe('awaiting');
  });
  test('the other states pass through', () => {
    expect(shownChildState('waiting', 2, [{ kind: 'command' }])).toBe('waiting');
    expect(shownChildState('ended', 2, [])).toBe('ended');
  });
});

describe('agentsAtWorkBreakdown', () => {
  // The live case of 13/12: a chat whose one child (a coordinator, turn closed)
  // runs four agents, plus one of its own that is still listed but finished.
  const tree = [
    kid('crm', 'root', 'awaiting'),
    kid('e214', 'crm', 'working'),
    kid('8086', 'crm', 'working'),
    kid('6809', 'crm', 'working'),
    kid('8bb5', 'crm', 'working'),
    kid('old', 'root', 'ended'),
  ];
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, 'it', vars);
  test('the parent says its four agents go through its one visible child', () => {
    const b = agentsAtWorkBreakdown(tree, 'root');
    expect(b).toEqual({ atWork: 4, viaChildren: 1 });
    expect(agentsAtWorkText(tr, b)).toBe('4 al lavoro tramite 1 sottoagente');
  });
  test('the coordinator, whose agents are all direct children, keeps the plain count', () => {
    const b = agentsAtWorkBreakdown(tree, 'crm');
    expect(b).toEqual({ atWork: 4, viaChildren: 0 });
    expect(agentsAtWorkText(tr, b)).toBe('4 sottoagenti al lavoro');
  });
  test('work both direct and deeper names every live direct child', () => {
    const b = agentsAtWorkBreakdown([...tree, kid('solo', 'root', 'working')], 'root');
    expect(b).toEqual({ atWork: 5, viaChildren: 2 });
    expect(agentsAtWorkText(tr, b)).toBe('5 al lavoro tramite 2 sottoagenti');
  });
  test('an idle direct child with no work below it is not a path the work goes through', () => {
    const b = agentsAtWorkBreakdown([...tree, kid('idle', 'root', 'waiting'), kid('idle2', 'root', 'awaiting')], 'root');
    expect(b).toEqual({ atWork: 4, viaChildren: 1 });
  });
  test('mixed: two direct children at work plus three under another child goes through three children', () => {
    const mixed = [
      kid('d1', 'root', 'working'),
      kid('d2', 'root', 'working'),
      kid('hub', 'root', 'awaiting'),
      kid('n1', 'hub', 'working'),
      kid('n2', 'hub', 'working'),
      kid('n3', 'hub', 'working'),
      kid('idle', 'root', 'waiting'),
    ];
    expect(agentsAtWorkBreakdown(mixed, 'root')).toEqual({ atWork: 5, viaChildren: 3 });
  });
  test('the count is the same as agentsAtWorkUnder', () => {
    expect(agentsAtWorkBreakdown(tree, 'root').atWork).toBe(agentsAtWorkUnder(tree, 'root'));
  });
});
