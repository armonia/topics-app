/**
 * Under Tauri a write to the data server carries the person's signature, a read
 * does not, and a shell that cannot sign sends the write as it was.
 * `enrollPersonKey` hands the server the public half of the key.
 *
 * Same mock of `./index` as `net.tauri.test.ts` (see there for why), and the
 * Tauri IPC is a fake `window.__TAURI_INTERNALS__`.
 *
 * @covers PERSON-SIG-01
 */
import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test';

let realIndex: {
  isTauri: boolean;
  isDesktop: boolean;
  shellKind: 'tauri' | 'web';
  detectShell: () => 'tauri' | 'web';
};

const PROXY = 'http://127.0.0.1:13333';
const SIGNED = '1700000000000.c2ln';

type Call = { url: string; headers: Headers; method?: string };
let calls: Call[];
let invokes: Array<{ cmd: string; args?: Record<string, unknown> }>;
let signFails = false;

async function loadNet() {
  const { installNetShim, __resetNetShimForTests, apiFetch } = await import('./net');
  return { installNetShim, __resetNetShimForTests, apiFetch };
}
async function loadKey() {
  const { enrollPersonKey } = await import('./personKey');
  return { enrollPersonKey };
}
let net: Awaited<ReturnType<typeof loadNet>>;
let key: Awaited<ReturnType<typeof loadKey>>;

function makeSpy(): typeof globalThis.fetch {
  return ((input: unknown, init?: RequestInit) => {
    const isReq = typeof input === 'object' && input !== null && 'url' in (input as object);
    const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
    const headers = new Headers((init?.headers as HeadersInit | undefined) ?? (isReq ? (input as Request).headers : undefined));
    calls.push({ url, headers, method: init?.method ?? (isReq ? (input as Request).method : undefined) });
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as unknown as typeof globalThis.fetch;
}

const realFetch = globalThis.fetch;
const realWindow = (globalThis as unknown as { window?: unknown }).window;
const w = globalThis as unknown as { window?: Record<string, unknown>; fetch?: unknown };

beforeAll(async () => {
  const { isTauri, isDesktop, shellKind, detectShell } = await import('./index');
  realIndex = { isTauri, isDesktop, shellKind, detectShell };
  mock.module('./index', () => ({ ...realIndex, isTauri: true, isDesktop: true, shellKind: 'tauri' as const, detectShell: () => 'tauri' as const }));
  net = await loadNet();
  key = await loadKey();
});

beforeEach(() => {
  calls = [];
  invokes = [];
  signFails = false;
  w.window = {
    fetch: makeSpy(),
    EventSource: undefined,
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, args?: Record<string, unknown>) => {
        invokes.push({ cmd, args });
        if (signFails) return Promise.reject(new Error('no keychain'));
        if (cmd === 'person_sign') return Promise.resolve(SIGNED);
        if (cmd === 'person_public_key') return Promise.resolve('cHVibGljLWtleQ==');
        return Promise.reject(new Error(`unknown command ${cmd}`));
      },
    },
  };
  w.fetch = w.window.fetch;
  net.__resetNetShimForTests();
});

afterAll(() => {
  mock.module('./index', () => realIndex);
  mock.restore();
  w.fetch = realFetch;
  if (realWindow === undefined) delete w.window;
  else w.window = realWindow as Record<string, unknown>;
});

const wrappedFetch = () => w.window!.fetch as typeof fetch;

/** installNetShim also enrolls the person key under Tauri: let that finish, then start the record clean. */
async function install() {
  net.installNetShim();
  await new Promise((r) => setTimeout(r, 0));
  calls = [];
  invokes = [];
}

describe('the person signature on writes (Tauri)', () => {
  test('a POST to the server carries the signature, signed on method and path without query', async () => {
    await install();
    await wrappedFetch()('/api/tasks?x=1', { method: 'post', headers: { 'X-Client-Id': 'tab-1' } });
    expect(calls[0]!.url).toBe(`${PROXY}/api/tasks?x=1`);
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
    expect(calls[0]!.headers.get('X-Client-Id')).toBe('tab-1');
    expect(invokes).toEqual([{ cmd: 'person_sign', args: { method: 'POST', path: '/api/tasks' } }]);
  });

  test('a GET and a HEAD are not signed and never ask the shell', async () => {
    await install();
    await wrappedFetch()('/api/topics');
    await wrappedFetch()('/api/topics', { method: 'HEAD' });
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(c.headers.get('X-Topics-Person-Signature')).toBeNull();
    expect(invokes).toEqual([]);
  });

  test('a write through apiFetch (absolute proxy URL) is signed too', async () => {
    await install();
    // In a browser `window` is the global; here the shimmed fetch is handed over by hand.
    w.fetch = w.window!.fetch;
    await net.apiFetch('/api/chat/tool-response', { method: 'POST', body: '{}' });
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
  });

  test('a write to another origin is left alone', async () => {
    await install();
    await wrappedFetch()('https://example.test/api/x', { method: 'POST' });
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBeNull();
    expect(invokes).toEqual([]);
  });

  test('when the shell cannot sign, the write goes out without the header', async () => {
    signFails = true;
    await install();
    await wrappedFetch()('/api/tasks', { method: 'PATCH', headers: { 'X-Client-Id': 'tab-1' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBeNull();
    expect(calls[0]!.headers.get('X-Client-Id')).toBe('tab-1');
  });
});

describe('enrollPersonKey', () => {
  test('installNetShim under Tauri sends the public key to the server', async () => {
    net.installNetShim();
    await new Promise((r) => setTimeout(r, 0));
    expect(invokes.some((i) => i.cmd === 'person_public_key')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/api/person-key') && c.method === 'POST')).toBe(true);
  });

  test('posts the public key with the interface mark', async () => {
    const sent: Array<{ path: string; init?: RequestInit }> = [];
    const ok = await key.enrollPersonKey(async (path, init) => { sent.push({ path, init }); return new Response('{}', { status: 200 }); });
    expect(ok).toBe(true);
    expect(sent[0]!.path).toBe('/api/person-key');
    expect(sent[0]!.init?.method).toBe('POST');
    expect((sent[0]!.init?.headers as Record<string, string>)['X-Topics-Action-Origin']).toBe('interface');
    expect(JSON.parse(String(sent[0]!.init?.body))).toEqual({ publicKey: 'cHVibGljLWtleQ==' });
  });

  test('without the command it sends nothing and says false', async () => {
    signFails = true;
    let called = false;
    const ok = await key.enrollPersonKey(async () => { called = true; return new Response('{}'); });
    expect(ok).toBe(false);
    expect(called).toBe(false);
  });
});
