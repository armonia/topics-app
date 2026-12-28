/**
 * What the dispatch load gauge DRAWS for a given machine reading: word, ring
 * fill, tone, colour, accessible name, and the pieces that must stay absent.
 *
 * These cases ran in `tests/e2e/board-dispatch-load-gauge.spec.ts` against a
 * stubbed capacity probe: none of them needs a layout engine. The browser spec
 * keeps the real paths (popover, brakes, spend stop, geometry, phone width).
 *
 * (No DOM here: the mounting is `renderToStaticMarkup`, as in
 * `GlobalCapControl.test.tsx`.)
 *
 * @covers KANBAN-79, MACHINE-60
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CheckQueueChip, DispatchLoadGauge } from './DispatchLoadGauge';
import { GlobalCapAdvanced, GlobalCapControl } from './GlobalCapControl';
import { MachineBusyLine } from '../Shared/MachineBusyLine';
import { adoptDispatchCapacity, adoptGlobalCap } from '../../state/globalDispatchCap';
import type { DispatchCapacity } from '../../lib/board';

/** A 12-core machine at rest on a recommended 4, the one the browser spec stubs. */
const machine = (over: Partial<DispatchCapacity> = {}): DispatchCapacity => ({
  recommended: 4,
  cores: 12,
  totalMemGB: 32,
  availableMemGB: 18,
  load1: 3.2,
  running: 0,
  machineCpuPct: 41,
  machineMemPct: 44,
  oursCores: 0,
  budgetCores: 6,
  budgetShare: 0.6,
  budgetCoreUnits: 7.2,
  usableCoreUnits: 7.2,
  usedCoreUnits: 0,
  usedMemGB: 4,
  otherCoreUnits: 1,
  agentCostMemGB: 3,
  freeQuotaMemGB: null,
  frozen: 0,
  reason: '12 core, base 4',
  ...over,
});

beforeEach(() => {
  adoptGlobalCap({ maxAgentsAuto: true, maxAgents: 4, maxAgentsMode: 'count' });
  adoptDispatchCapacity(machine());
});

function gauge(over: Partial<DispatchCapacity>) {
  adoptDispatchCapacity(machine(over));
  const html = renderToStaticMarkup(<DispatchLoadGauge />);
  const attr = (name: string) => html.match(new RegExp(` ${name}="([^"]*)"`))?.[1];
  return {
    word: html.match(/data-testid="dispatch-load-word"[^>]*>([^<]*)</)?.[1],
    fill: attr('data-fill'),
    tone: attr('data-tone'),
    role: attr('role'),
    now: attr('aria-valuenow'),
    max: attr('aria-valuemax'),
    label: attr('aria-label'),
    cls: attr('class') ?? '',
  };
}

const label = (running: number) => `Carico del dispatcher: ${running} di 4 agent al lavoro. Apri per i numeri.`;

describe('the reading on the button', () => {
  test('GAUGE-01: 2 of 4 is half a ring, the light word, neutral', () => {
    const g = gauge({ running: 2 });
    expect(g).toMatchObject({ word: 'leggero', fill: '0.50', tone: 'idle', role: 'meter', now: '2', max: '4', label: label(2) });
  });

  test('GAUGE-02: 4 of 4 is a full ring, the full word, amber', () => {
    const g = gauge({ running: 4 });
    expect(g).toMatchObject({ word: 'pieno', fill: '1.00', tone: 'full', now: '4', max: '4', label: label(4) });
    expect(g.cls).toContain('dark:text-amber-300');
  });

  test('GAUGE-03: 5 of 4 keeps the ring full, the tone says past it, rose', () => {
    const g = gauge({ running: 5 });
    expect(g).toMatchObject({ word: 'oltre il limite', fill: '1.00', tone: 'over', now: '5', max: '4', label: label(5) });
    expect(g.cls).toContain('dark:text-rose-300');
  });
});

describe('what stays absent', () => {
  test('GAUGE-05: the settings panel states the limit once and draws no second gauge', () => {
    adoptDispatchCapacity(machine({ running: 2 }));
    // The board's panel: the everyday choice on top, the brakes under Advanced.
    const html = renderToStaticMarkup(<><GlobalCapControl quiet /><GlobalCapAdvanced /></>);
    expect(html.replace(/<[^>]*>/g, ' ')).toContain('al massimo 4');
    expect(html).not.toContain('data-testid="dispatch-load-summary"');
  });

  test('GAUGE-08: nothing measured is said as not measurable, never 0%', () => {
    const html = renderToStaticMarkup(<MachineBusyLine shares={machine({ machineCpuPct: null, machineMemPct: null, availableMemGB: null })} />);
    expect(html).toContain('data-tone="unknown"');
    expect(html).toContain('Occupazione del Mac non misurabile');
    expect(html.replace(/<[^>]*>/g, ' ')).not.toContain('%');
  });

  test('GAUGE-CQ0: no queue chip while nothing waits, one when something does', () => {
    adoptDispatchCapacity(machine({ checkQueue: { waiting: 0, running: 1, waitingMemMB: 0 } } as Partial<DispatchCapacity>));
    expect(renderToStaticMarkup(<CheckQueueChip />)).toBe('');
    adoptDispatchCapacity(machine({ checkQueue: { waiting: 3, running: 1, waitingMemMB: 3072 } } as Partial<DispatchCapacity>));
    expect(renderToStaticMarkup(<CheckQueueChip />)).toContain('data-testid="check-queue-weight"');
  });
});
