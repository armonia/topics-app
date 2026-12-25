/**
 * WHICH UNIT A CAP IS WRITTEN IN, by how the machine pays.
 *
 * Whoever pays per use must be able to set a cap in dollars with no quota
 * history; whoever has a subscription never sees dollars, history or not.
 *
 * @covers KANBAN-12, KANBAN-07
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as React from 'react';
import { mount, type Harness } from '../../test/reactHarness';
import type { MachinePayment } from '../../../../shared/usage-amount';
import { adoptQuotaRate } from '../../state/quotaRate';
import { adoptSpend } from '../../state/globalDispatchCap';
import { SpendCapControl } from './SpendCapControl';

const realFetch = globalThis.fetch;
let harness: Harness | null = null;
afterEach(() => { harness?.unmount(); harness = null; globalThis.fetch = realFetch; adoptQuotaRate(null); });

const DOLLARS = /\$|dollar/i;
const at = (id: string) => harness!.last().hosts.find((h) => h.props['data-testid'] === id);
const text = () => harness!.last().text;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

function draw(agentPayment: MachinePayment, rate: number | null, caps = { task: 0, day: 0 }): string[] {
  const sent: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.body) sent.push(String(init.body));
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  adoptQuotaRate(rate);
  adoptSpend({ agentPayment, agentCostCapCents: caps.task, agentCostCapCents24h: caps.day, agentSpendCents24h: 120, agentSpendCentsTotal: 900 });
  harness = mount(React.createElement(SpendCapControl));
  return sent;
}
const write = (id: string, value: string) => (at(id)!.props.onBlur as (e: { target: { value: string } }) => void)({ target: { value } });

describe('pay per use', () => {
  // An old history does not turn dollars off: the machine may have had a plan once.
  test.each([null, 0.05])('a cap is set and read in dollars (rate %p)', async (rate) => {
    const sent = draw('metered', rate, { task: 1234, day: 0 });
    expect(at('spend-cap-day')!.props.disabled).toBe(false);
    expect(at('spend-cap-task')!.props.value).toBe('12.34');
    expect(text()).toMatch(/Tetto per card \(dollari\)/);
    expect(text()).toMatch(/1,20\s\$ nelle ultime 24h/);
    expect(text()).not.toContain('settimana');
    write('spend-cap-day', '5.5');
    await settle();
    expect(sent.join()).toContain('{"value":550,"unit":"currency"}');
  });
});

describe('a subscription', () => {
  test('with a history the cap is a share of the week, never dollars', () => {
    draw('plan', 0.05, { task: 1000, day: 2000 });
    expect(at('spend-cap-task')!.props.value).toBe('0.5');
    expect(at('spend-cap-day')!.props.disabled).toBe(false);
    expect(text()).not.toMatch(DOLLARS);
  });
  test('just installed, no history: no dollars, and the reason a cap has to wait', () => {
    draw('plan', null);
    expect(at('spend-cap-day')!.props.disabled).toBe(true);
    expect(text()).toContain('Manca lo storico della quota');
    expect(text()).not.toMatch(DOLLARS);
  });
});

describe('both on one machine', () => {
  test('the cap stays a share, and what it is worth for the pay-per-use jobs is said in words', () => {
    draw('mixed', 0.05, { task: 1000, day: 0 });
    expect(at('spend-cap-task')!.props.value).toBe('0.5');
    expect(at('spend-cap-mixed')).toBeDefined();
    expect(text()).toMatch(/a consumo.*10,00\s\$ per card/);
  });
  test('with no history the cap is in dollars, and it says why', async () => {
    const sent = draw('mixed', null);
    expect(text()).toMatch(/a consumo.*manca lo storico/);
    write('spend-cap-task', '3');
    await settle();
    expect(sent.join()).toContain('"agentCostCapCents":300');
  });
});

describe('not known', () => {
  test('no dollars, and a line that says why a cap cannot be set yet', () => {
    draw('unknown', null, { task: 0, day: 500 });
    expect(at('spend-cap-task')!.props.disabled).toBe(true);
    expect(text()).toContain('come paga questa macchina');
    expect(text()).not.toMatch(DOLLARS);
    // The cap that is already there can still go.
    expect(at('spend-cap-day-clear')).toBeDefined();
  });
});
