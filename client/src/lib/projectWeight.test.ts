/** @covers USAGE-43 */
import { describe, expect, it } from 'bun:test';
import type { ConsumptionNode, ConsumptionNodeKind } from '../../../shared/consumption-tree';
import { emptyTree, treeReducer, treeRows, treeStatus } from './consumptionTree';
import { readWeights, withWeights } from './projectWeight';

const node = (id: string, kind: ConsumptionNodeKind, title: string | null, children: ConsumptionNode[] = []): ConsumptionNode => ({
  id, kind, title, cpuPct: 0, memMB: 100, startedAt: null, state: null, reason: null, quotaPct: null, elsewhere: null, count: null, open: null, children,
});
const over = (cause: 'cpu' | 'mem', value: number, reference: number) => ({ cause, value, basis: 'usual', reference });

const rows = (report: unknown) => {
  const projects = ['heavy', 'young', 'fine'].map((name) => node(name, 'project', name, [node(`c-${name}`, 'chat', 'a chat')]));
  const root = node('machine', 'machine', null, [node('topics', 'topics', null, projects)]);
  const state = treeReducer(emptyTree(), { type: 'read', root: withWeights(root, readWeights(report)) });
  return new Map(treeRows(state).map((row) => [row.node.id, treeStatus(row)]));
};

describe('the weight flag of a project row', () => {
  it('flags the excess and the learning, says nothing of a project in its norm', () => {
    const got = rows({ projects: [
      { project: 'heavy', status: 'over', over: [over('mem', 1638, 410)] },
      { project: 'fine', status: 'normal', over: [] },
    ] });
    // All three take no processor: only the one over keeps a row of its own among the gathered.
    expect(got.get('heavy')).toEqual({ look: 'over', key: 'consumption.weight.usual', vars: { now: '1,6 GB', ref: '0,4' } });
    expect(got.has('fine')).toBe(false);
    expect(got.has('young')).toBe(false);
  });

  it('a project never weighed is being learned, and no report means no flag', () => {
    const young = node('p', 'project', 'young');
    expect(withWeights(young, readWeights({ projects: [] }))).toHaveProperty('weight', { state: 'learning' });
    expect(withWeights(young, readWeights({ error: 'not found' }))).not.toHaveProperty('weight');
  });

  it('memory comes first when both are over, and the processor is said in cores', () => {
    const got = rows({ projects: [{ project: 'heavy', status: 'over', over: [over('cpu', 120, 10), over('mem', 640, 200)] }] });
    expect(got.get('heavy')?.vars).toEqual({ now: '640 MB', ref: '200', now2: 'CPU 1,2 core', ref2: '0,1' });
  });
});
