/**
 * Whether a project weighs what it usually does (`GET /api/usage/project-weight`),
 * put on its row of the consumption tree. A project in the norm gets nothing.
 */
import type { ConsumptionNode } from '../../../shared/consumption-tree';
import { formatMem } from './machineProcesses';

export interface Excess {
  cause: 'cpu' | 'mem';
  /** MB, or % of one core. */
  value: number;
  basis: 'usual' | 'bestWeek' | 'cap';
  reference: number;
}

export type ProjectWeight = { state: 'learning' } | { state: 'over'; over: Excess[] };

interface Row { project: string; status: string; over?: Excess[] }

/** By project name, `null` for one in the norm. `null` altogether when the answer is not the report. */
export function readWeights(raw: unknown): ReadonlyMap<string, ProjectWeight | null> | null {
  const rows = (raw as { projects?: Row[] } | null)?.projects;
  if (!Array.isArray(rows)) return null;
  return new Map(rows.map((r) => [r.project, r.status === 'learning' ? { state: 'learning' } : r.over?.length ? { state: 'over', over: r.over } : null]));
}

/** The tree with each project's flag on it. A project the server has never weighed is still being learned. */
export function withWeights(node: ConsumptionNode, weights: ReadonlyMap<string, ProjectWeight | null> | null): ConsumptionNode {
  if (!weights) return node;
  if (node.kind !== 'project') return { ...node, children: node.children.map((c) => withWeights(c, weights)) };
  if (node.title === null) return node;
  const known = weights.get(node.title);
  const weight: ProjectWeight | null = known === undefined ? { state: 'learning' } : known;
  return weight ? Object.assign({ ...node }, { weight }) : node;
}

const decimal = (n: number) => n.toFixed(1).replace('.', ',');

/** The two figures share the unit of the first: «1,6 GB» against «0,4». */
function figures({ cause, value, reference }: Excess): { now: string; ref: string } {
  if (cause === 'cpu') return { now: `CPU ${decimal(value / 100)} core`, ref: decimal(reference / 100) };
  return { now: formatMem(value), ref: value >= 1000 ? decimal(reference / 1024) : `${Math.round(reference)}` };
}

const KEYS = { usual: 'consumption.weight.usual', bestWeek: 'consumption.weight.bestWeek', cap: 'consumption.weight.cap' };

/** The word of a project's row: memory first when both are over. */
export function weightStatus(weight: ProjectWeight | undefined) {
  if (!weight) return null;
  if (weight.state === 'learning') return { look: 'learning' as const, key: 'consumption.weight.learning' };
  const [first, second] = [...weight.over].sort((a, b) => Number(a.cause === 'cpu') - Number(b.cause === 'cpu'));
  const shown = figures(first!);
  if (!second) return { look: 'over' as const, key: KEYS[first!.basis], vars: shown };
  const more = figures(second);
  return { look: 'over' as const, key: 'consumption.weight.both', vars: { ...shown, now2: more.now, ref2: more.ref } };
}
