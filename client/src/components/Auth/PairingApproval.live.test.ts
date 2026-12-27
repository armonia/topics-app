/**
 * The approval card that arrives LIVE must approve the request it shows.
 *
 * The `auth:pair-requested` frame names the request `requestId`, the pending
 * list names it `id`. The card read `id` from both, so one that arrived live
 * sent an approval with no request in it: the server answered 404, the card
 * left the screen as if it had worked, and the device kept waiting. The frame
 * used here is checked by the wire schema first, so it cannot drift from the
 * one the server sends.
 *
 * @covers PAIRING-04
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as React from 'react';
import { mount, type Harness } from '../../test/reactHarness';
import { validateOutbound } from '../../../../shared/ws-outbound';
import { PairingApproval } from './PairingApproval';

const realFetch = globalThis.fetch;
const realWindow = (globalThis as { window?: unknown }).window;
let harness: Harness | null = null;
let approvals: Record<string, unknown>[] = [];
let approveStatus = 200;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => {
  approvals = [];
  approveStatus = 200;
  (globalThis as { window?: unknown }).window = new EventTarget();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/auth/pair/pending')) return json({ requests: [] });
    if (url.includes('/api/auth/devices')) return json({ people: [] });
    if (url.includes('/api/auth/pair/approve')) {
      approvals.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json(approveStatus === 200 ? { ok: true } : { error: 'pairing_expired' }, approveStatus);
    }
    return json({}, 404);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  harness?.unmount();
  harness = null;
  globalThis.fetch = realFetch;
  if (realWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = realWindow;
});

const byTestId = (id: string) => harness!.last().hosts.find((h) => h.props['data-testid'] === id);

async function openLiveCard(): Promise<void> {
  harness = mount(React.createElement(PairingApproval));
  await settle();
  const frame = {
    type: 'auth:pair-requested', requestId: 'request-live', code: 'ABC-123', name: 'Mac', ip: '192.0.2.7',
  };
  expect(validateOutbound(frame).ok).toBe(true);
  window.dispatchEvent(new CustomEvent('topics:auth-pair-requested', { detail: frame }));
  await settle();
  expect(byTestId('pair-request-card')).toBeDefined();
}

async function approve(): Promise<void> {
  (byTestId('pair-approve-owner')!.props.onClick as () => void)();
  await settle();
}

describe('PairingApproval · a card that arrives live', () => {
  test('approves the request it shows, and leaves once approved', async () => {
    await openLiveCard();
    await approve();
    expect(approvals).toEqual([{ requestId: 'request-live' }]);
    expect(byTestId('pair-request-card')).toBeUndefined();
  });

  test('a refused approval keeps the card and says it failed', async () => {
    approveStatus = 404;
    await openLiveCard();
    await approve();
    expect(byTestId('pair-request-card')).toBeDefined();
    expect(byTestId('pair-approve-failed')).toBeDefined();
  });

  test('the resolved frame removes the live card', async () => {
    await openLiveCard();
    window.dispatchEvent(new CustomEvent('topics:auth-pair-resolved', { detail: { requestId: 'request-live', approved: true } }));
    await settle();
    expect(byTestId('pair-request-card')).toBeUndefined();
  });
});
