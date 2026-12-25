/**
 * A CAP THAT DID NOT SAVE SAYS SO.
 *
 * The write is optimistic and rolls back on failure, and the rollback was the
 * only trace: the box went quietly back to the old cap, and whoever typed a
 * spending limit could believe it was in place. Driven through the real
 * control and the real store; only the network is faked.
 *
 * @covers KANBAN-12
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as React from 'react';
import { mount, type Harness } from '../../test/reactHarness';
import { SpendCapControl } from './SpendCapControl';
import { adoptQuotaRate } from '../../state/quotaRate';
import { adoptSpend } from '../../state/globalDispatchCap';

const realFetch = globalThis.fetch;
let harness: Harness | null = null;
afterEach(() => { harness?.unmount(); harness = null; globalThis.fetch = realFetch; adoptQuotaRate(null); });

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const hasError = () => harness!.last().hosts.some((h) => h.props['data-testid'] === 'spend-cap-error');

function drive(status: number) {
  adoptQuotaRate(0.05);
  adoptSpend({ agentPayment: 'plan', agentCostCapCents: 0, agentCostCapCents24h: 0, agentSpendCents24h: 120, agentSpendCentsTotal: 900 });
  globalThis.fetch = (async () => new Response(
    JSON.stringify(status === 200 ? { agentCostCapCents24h: 500 } : { error: 'boom' }),
    { status, headers: { 'content-type': 'application/json' } },
  )) as unknown as typeof fetch;
  harness = mount(React.createElement(SpendCapControl));
  const day = harness.last().hosts.find((h) => h.props['data-testid'] === 'spend-cap-day')!;
  (day.props.onBlur as (e: { target: { value: string } }) => void)({ target: { value: '5' } });
}

describe('SpendCapControl · the outcome of a cap write', () => {
  test('a rejected write shows an error next to the caps', async () => {
    drive(500);
    await settle();
    expect(hasError()).toBe(true);
  });

  test('a write that lands shows none', async () => {
    drive(200);
    await settle();
    expect(hasError()).toBe(false);
  });
});

describe('SpendCapControl · a cap with no quota history', () => {
  const at = (id: string) => harness!.last().hosts.find((h) => h.props['data-testid'] === id);

  test('the cap is said to be there, never as «none», a dash or dollars, and can be taken off', async () => {
    const sent: string[] = [];
    adoptQuotaRate(null);
    adoptSpend({ agentPayment: 'plan', agentCostCapCents: 0, agentCostCapCents24h: 500, agentSpendCents24h: 120, agentSpendCentsTotal: 900 });
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.body) sent.push(String(init.body));
      return new Response(JSON.stringify({ agentCostCapCents24h: 0 }), { headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    harness = mount(React.createElement(SpendCapControl));
    expect(at('spend-cap-day')!.props.placeholder).toBe('attivo');
    expect(at('spend-cap-task')!.props.placeholder).toBe('nessuno');
    expect(at('spend-cap-distance')).toBeDefined();
    expect(harness.last().text).toContain('24%');
    expect(harness.last().text).not.toMatch(/\$|(^|\s)-(\s|$)/);
    // Only a cap that exists can be taken off.
    expect(at('spend-cap-task-clear')).toBeUndefined();
    (at('spend-cap-day-clear')!.props.onClick as () => void)();
    await settle();
    expect(sent.join()).toContain('0');
    expect(at('spend-cap-day')!.props.placeholder).toBe('nessuno');
    expect(at('spend-cap-day-clear')).toBeUndefined();
  });

  test('«Remove» is outside the label, whose click would press it', () => {
    adoptQuotaRate(null);
    adoptSpend({ agentPayment: 'plan', agentCostCapCents: 300, agentCostCapCents24h: 500, agentSpendCents24h: 120, agentSpendCentsTotal: 900 });
    harness = mount(React.createElement(SpendCapControl));
    const inside = (node: unknown): string[] => {
      if (Array.isArray(node)) return node.flatMap(inside);
      const props = (node as { props?: { testId?: string; children?: unknown } } | null)?.props;
      return props ? [props.testId ?? '', ...inside(props.children)] : [];
    };
    const labels = harness.last().hosts.filter((h) => h.type === 'label');
    expect(labels).toHaveLength(2);
    expect(labels.flatMap((l) => inside(l.props.children)).filter((id) => id.endsWith('-clear'))).toEqual([]);
    expect(at('spend-cap-task-clear')).toBeDefined();
  });
});
