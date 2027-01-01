/**
 * The hub's part of the bell across a hub that goes down and comes back in one
 * window, and across a new window that finds it silent. The real hook runs on
 * the hook runtime of `test/reactHarness`; the hub is a fake `fetch` and frames
 * fed as the socket would.
 *
 * @covers HUBBR-04, HUBBR-06
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { installFakeWindow, uninstallFakeWindow } from '../test/fakeWindow';
import { mount, type Harness } from '../test/reactHarness';
import { _adoptForTests, _resetForTests, _seedForTests, _setSnapshotFetchForTests } from '../state/hubLive';
import { _resetProxyActivityForTests } from '../state/proxyActivity';
import { clearBellExtras } from '../state/bellExtras';
import { apiFetch } from '../lib/shell/net';
import { useBellHub } from './useBellHub';
import { retryHub } from './useBellPanel';

const realFetch = globalThis.fetch;
let asked: string[] = [];
let snapshotAsked = 0;
let read: ReturnType<typeof useBellHub>;
let harness: Harness | null = null;

/** Runs the real hook and hands each render's answer to the test. */
function Probe({ onRead }: { onRead: (next: ReturnType<typeof useBellHub>) => void }) {
  onRead(useBellHub());
  return null;
}
const keep = (next: ReturnType<typeof useBellHub>) => { read = next; };

const settle = () => new Promise((r) => setTimeout(r, 20));
const hubRoutes = () => asked.filter((p) => p.startsWith('/api/hub/') || p.startsWith('/api/switchboard/'));
const lists = () => [read.hub.failed.map((f) => f.key), read.hub.contradictions.map((c) => c.why)];

const up = (at: number) => _adoptForTests({ type: 'hub:live', topic: 'automations', data: { needsYou: 0, broken: 1 }, at });
const down = (at: number) => _adoptForTests({ type: 'hub:live', topic: 'automations', error: 'hub down', down: true, at });
const silentSnapshot = async () => {
  snapshotAsked++;
  return new Response(JSON.stringify({ automations: { error: 'hub down', at: 5 } }));
};

/** A new window: nothing in the module stores, only what the device kept. */
function newWindow(): void {
  harness?.unmount();
  _resetForTests();
  clearBellExtras();
  _resetProxyActivityForTests({ fetch: apiFetch });
  harness = null;
}

beforeEach(() => {
  installFakeWindow();
  // The hub lists and the proxy log are re-read on a visibility edge: the hook subscribes to it.
  Object.assign(globalThis.document, { addEventListener: () => {}, removeEventListener: () => {} });
  asked = [];
  snapshotAsked = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    asked.push(path);
    const body = path === '/api/hub/automations'
      ? { cards: {}, broken: [{ key: 'gh:docs', provider: 'github', title: 'Docs', level: 'rotto', since: 1, history: [{ at: 1, outcome: 'error' }] }] }
      : path === '/api/hub/contesto' ? { contradictions: { items: [{ why: 'two rules disagree' }] } } : {};
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  _setSnapshotFetchForTests(silentSnapshot);
});

afterAll(() => {
  newWindow();
  globalThis.fetch = realFetch;
  _setSnapshotFetchForTests(null);
  uninstallFakeWindow();
});

describe('HUBBR-04: the bell across a hub that goes down in an open window', () => {
  test('the rows go, not even «Retry» asks the hub, and they come back without a reload', async () => {
    newWindow();
    _setSnapshotFetchForTests(async () => new Response('{}', { status: 503 }));
    harness = mount(<Probe onRead={keep} />);
    up(1);
    await settle();
    expect(lists()).toEqual([['gh:docs'], ['two rules disagree']]);

    _setSnapshotFetchForTests(silentSnapshot);
    down(2);
    await settle();
    expect({ present: read.present, answering: read.answering }).toEqual({ present: true, answering: false });
    expect(lists()).toEqual([[], []]);

    asked = [];
    await retryHub();
    await settle();
    expect(snapshotAsked).toBeGreaterThan(0);
    expect(hubRoutes()).toEqual([]);

    // The same counters as before the silence: the lists are read again all the same.
    up(10);
    await settle();
    expect(read.answering).toBe(true);
    expect(lists()).toEqual([['gh:docs'], ['two rules disagree']]);
  });
});

describe('HUBBR-06: a hub silent from the start of a window', () => {
  test('a hub this device has read before is still said to be silent', async () => {
    newWindow();
    harness = mount(<Probe onRead={keep} />);
    up(1);
    await settle();

    // The reload: the snapshot holds errors only, the hub is never read again.
    newWindow();
    asked = [];
    harness = mount(<Probe onRead={keep} />);
    await _seedForTests(silentSnapshot);
    await settle();
    expect({ present: read.present, answering: read.answering }).toEqual({ present: true, answering: false });
    expect(hubRoutes()).toEqual([]);
  });

  test('a device that never read a hub is told nothing', async () => {
    newWindow();
    harness = mount(<Probe onRead={keep} />);
    await _seedForTests(silentSnapshot);
    await settle();
    expect(read.present).toBe(false);
  });
});
