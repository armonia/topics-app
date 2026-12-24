/**
 * In the desktop app a choice the server refuses is signed once and sent again:
 * the person with a key is not locked out of their own notices.
 *
 * @covers NOTIF-ROUTE-02
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';

const SIGNED = '1700000000000.0123456789abcdef0123456789abcdef.c2ln';
const realFetch = globalThis.fetch;
const g = globalThis as unknown as { window?: Record<string, unknown>; fetch: unknown };
const realWindow = g.window;
let realShell: Record<string, unknown>;

beforeAll(async () => {
  const { isTauri, isDesktop, shellKind, detectShell } = await import('./shell/index');
  realShell = { isTauri, isDesktop, shellKind, detectShell };
  mock.module('./shell/index', () => ({ ...realShell, isTauri: true, isDesktop: true, shellKind: 'tauri', detectShell: () => 'tauri' }));
});
afterAll(() => {
  mock.module('./shell/index', () => realShell);
  g.fetch = realFetch;
  if (realWindow === undefined) delete g.window; else g.window = realWindow;
});

test('a refused choice is signed and sent again, once', async () => {
  const sent: { signature: string | null; body: unknown }[] = [];
  const signed: unknown[] = [];
  const server = (async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/api/person-key')) return new Response('{"enrolled":true}');
    const signature = new Headers(init?.headers).get('X-Topics-Person-Signature');
    sent.push({ signature, body: init?.body });
    return signature ? new Response('{}') : new Response('{"code":"person_only"}', { status: 403 });
  }) as typeof fetch;
  g.window = {
    fetch: server,
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args?: { method?: string; path?: string }) => {
        if (cmd !== 'person_sign') throw new Error(`unknown command ${cmd}`);
        signed.push([args?.method, args?.path]);
        return SIGNED;
      },
    },
  };
  const { installNetShim, __resetNetShimForTests } = await import('./shell/net');
  const { noticesApi } = await import('./apiNotices');
  __resetNetShimForTests();
  installNetShim();
  g.fetch = g.window.fetch;
  try { await noticesApi.choose('finished', { mac: false }); } finally { __resetNetShimForTests(); }

  expect(sent).toEqual([{ signature: null, body: '{"mac":false}' }, { signature: SIGNED, body: '{"mac":false}' }]);
  expect(signed).toEqual([['PUT', '/api/notifications/preferences/finished']]);
});
