/**
 * Under Tauri a write to the data server carries the person's signature (v2:
 * method, path with query, sha256 of the body), a read does not, and a shell
 * that cannot sign sends the write as it was. `enrollPersonKey` hands the
 * server the public half of the key, except where the shell publishes it
 * itself (macOS).
 *
 * Same mock of `./index` as `net.tauri.test.ts` (see there for why), and the
 * Tauri IPC is a fake `window.__TAURI_INTERNALS__`.
 *
 * @covers PERSON-SIG-01
 */
import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test';
import { createHash } from 'node:crypto';

let realIndex: {
  isTauri: boolean;
  isDesktop: boolean;
  shellKind: 'tauri' | 'web';
  detectShell: () => 'tauri' | 'web';
};

const PROXY = 'http://127.0.0.1:13333';
const SIGNED = '1700000000000.0123456789abcdef0123456789abcdef.c2ln';
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

type Call = { url: string; headers: Headers; method?: string };
let calls: Call[];
let invokes: Array<{ cmd: string; args?: Record<string, unknown> }>;
let signFails = false;
/** What the shell says about who publishes the public key: true = macOS keychain. */
let managed = false;

async function loadNet() {
  const { installNetShim, __resetNetShimForTests, apiFetch } = await import('./net');
  return { installNetShim, __resetNetShimForTests, apiFetch };
}
async function loadKey() {
  const { enrollPersonKey, subscribeEnrollNeed } = await import('./personKey');
  return { enrollPersonKey, subscribeEnrollNeed };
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
  managed = false;
  w.window = {
    fetch: makeSpy(),
    EventSource: undefined,
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, args?: Record<string, unknown>) => {
        invokes.push({ cmd, args });
        if (signFails) return Promise.reject(new Error('no keychain'));
        if (cmd === 'person_sign') return Promise.resolve(SIGNED);
        if (cmd === 'person_key_status') return Promise.resolve({ state: 'ok', remedy: null, managed });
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
  test('a POST with a body is signed on method, path with query and the sha256 of the body', async () => {
    await install();
    await wrappedFetch()('/api/tasks?x=1', { method: 'post', body: '{"a":"è"}', headers: { 'X-Client-Id': 'tab-1' } });
    expect(calls[0]!.url).toBe(`${PROXY}/api/tasks?x=1`);
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
    expect(calls[0]!.headers.get('X-Client-Id')).toBe('tab-1');
    expect(invokes).toEqual([{ cmd: 'person_sign', args: { method: 'POST', path: '/api/tasks?x=1', bodyHash: sha('{"a":"è"}') } }]);
  });

  test('a write with no body signs the hash of the empty string', async () => {
    await install();
    await wrappedFetch()('/api/tasks/1', { method: 'DELETE' });
    expect(invokes).toEqual([{ cmd: 'person_sign', args: { method: 'DELETE', path: '/api/tasks/1', bodyHash: EMPTY_SHA } }]);
  });

  test('the hash follows the bytes of binary and form bodies', async () => {
    await install();
    const bytes = new Uint8Array([1, 2, 3, 250]);
    await wrappedFetch()('/api/a', { method: 'PUT', body: bytes });
    await wrappedFetch()('/api/b', { method: 'PUT', body: bytes.buffer });
    await wrappedFetch()('/api/c', { method: 'POST', body: new URLSearchParams({ q: 'a b', r: 'è' }) });
    expect(invokes.map((i) => i.args!.bodyHash)).toEqual([sha(bytes), sha(bytes), sha('q=a+b&r=%C3%A8')]);
  });

  test('a body that cannot be read ahead goes out unsigned and never asks the shell', async () => {
    await install();
    await wrappedFetch()('/api/upload', { method: 'POST', body: new FormData() });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBeNull();
    expect(invokes).toEqual([]);
  });

  test('a Request passed as input is signed from its own method, url and body', async () => {
    await install();
    const request = new Request(`${PROXY}/api/items?z=9`, { method: 'PATCH', body: 'hello', headers: { 'X-Client-Id': 'tab-2' } });
    await wrappedFetch()(request);
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
    expect(calls[0]!.headers.get('X-Client-Id')).toBe('tab-2');
    expect(invokes).toEqual([{ cmd: 'person_sign', args: { method: 'PATCH', path: '/api/items?z=9', bodyHash: sha('hello') } }]);
    // The shim read a clone: the request still carries its body.
    expect(await request.text()).toBe('hello');
  });

  test('a GET and a HEAD are not signed and never ask the shell', async () => {
    await install();
    await wrappedFetch()('/api/topics');
    await wrappedFetch()('/api/topics?x=1', { method: 'HEAD' });
    await wrappedFetch()(new Request(`${PROXY}/api/topics`));
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c.headers.get('X-Topics-Person-Signature')).toBeNull();
    expect(invokes).toEqual([]);
  });

  test('a write through apiFetch (absolute proxy URL) is signed too', async () => {
    await install();
    // In a browser `window` is the global; here the shimmed fetch is handed over by hand.
    w.fetch = w.window!.fetch;
    await net.apiFetch('/api/chat/tool-response', { method: 'POST', body: '{}' });
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
    expect(invokes[0]!.args!.bodyHash).toBe(sha('{}'));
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
    await wrappedFetch()('/api/tasks', { method: 'PATCH', body: 'x', headers: { 'X-Client-Id': 'tab-1' } });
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

  test('a 403 on enrolment publishes the need for the code, or for a channel when none is configured', async () => {
    const needs: Array<string | null> = [];
    const off = key.subscribeEnrollNeed((n) => needs.push(n));
    const refuse = (codeChannel: boolean) => async (_path: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Response('{}', { status: 403 }) : new Response(JSON.stringify({ codeChannel }), { status: 200 });
    expect(await key.enrollPersonKey(refuse(true))).toBe(false);
    expect(await key.enrollPersonKey(refuse(false))).toBe(false);
    expect(await key.enrollPersonKey(async () => new Response('{}', { status: 200 }), '123456')).toBe(true);
    off();
    expect(needs).toEqual([null, 'code', 'no_channel', null]);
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

describe('readPersonKeyStatus', () => {
  test('passes the verdict through and asks again only on retry', async () => {
    const { readPersonKeyStatus } = await import('./personKey');
    expect(await readPersonKeyStatus()).toEqual({ state: 'ok', remedy: null, managed: false });
    expect(invokes).toEqual([{ cmd: 'person_key_status', args: { retry: false } }]);
    await readPersonKeyStatus(true);
    expect(invokes[1]).toEqual({ cmd: 'person_key_status', args: { retry: true } });
  });

  test('an older shell without the command gives null, not a throw', async () => {
    const { readPersonKeyStatus } = await import('./personKey');
    signFails = true;
    expect(await readPersonKeyStatus()).toBeNull();
  });
});
