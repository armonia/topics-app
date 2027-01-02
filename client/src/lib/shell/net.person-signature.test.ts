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
 * The replacement proof is `<ts>.<nonce>.<signature>` over `enroll\n<key>\n<ts>\n<nonce>`, and on macOS
 * (a Secure Enclave key) a refused key waits for the paired phone instead of asking for a code.
 *
 * @covers PERSON-SIG-01
 * @covers PERSON-SIG-11
 * @covers PERSON-GESTURE-01
 */
import { describe, test, expect, beforeAll, beforeEach, afterAll, afterEach, mock } from 'bun:test';
import { createHash } from 'node:crypto';
import type { GestureInit } from './personGesture';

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
/** The shell's verdict on its key. */
let shellState = 'ok';
/** The public key the shell hands out: 10 bytes by default (a software key), 64 for a Secure Enclave one. */
let publicKey = 'cHVibGljLWtleQ==';
const SE_KEY = Buffer.alloc(64, 7).toString('base64');

async function loadNet() {
  const { installNetShim, __resetNetShimForTests, apiFetch } = await import('./net');
  return { installNetShim, __resetNetShimForTests, apiFetch };
}
async function loadKey() {
  const m = await import('./personKey');
  const { __setEnrollPauseForTests } = await import('./personKey');
  return { ...m, __setEnrollPauseForTests };
}
let net: Awaited<ReturnType<typeof loadNet>>;
let key: Awaited<ReturnType<typeof loadKey>>;

let reserved = true;
function makeSpy(): typeof globalThis.fetch {
  return ((input: unknown, init?: RequestInit) => {
    const isReq = typeof input === 'object' && input !== null && 'url' in (input as object);
    const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
    // The question about the registered key, asked before a signature: a key is registered.
    if (url.endsWith('/api/person-key') && !init?.method) return Promise.resolve(new Response('{"enrolled":true}'));
    const headers = new Headers((init?.headers as HeadersInit | undefined) ?? (isReq ? (input as Request).headers : undefined));
    calls.push({ url, headers, method: init?.method ?? (isReq ? (input as Request).method : undefined) });
    const write = !['GET', 'HEAD', undefined].includes((init?.method ?? (isReq ? (input as Request).method : undefined))?.toUpperCase());
    // The server reserves the write to the person: it refuses it until the signature arrives.
    if (write && reserved && !headers.get('X-Topics-Person-Signature')) {
      return Promise.resolve(new Response(JSON.stringify({ code: 'person_only' }), { status: 403 }));
    }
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
  shellState = 'ok';
  publicKey = 'cHVibGljLWtleQ==';
  key.__setEnrollPauseForTests(async () => {});
  w.window = {
    fetch: makeSpy(),
    EventSource: undefined,
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, args?: Record<string, unknown>) => {
        invokes.push({ cmd, args });
        if (signFails) return Promise.reject(new Error('no keychain'));
        if (cmd === 'person_sign') return Promise.resolve(SIGNED);
        if (cmd === 'person_key_status') return Promise.resolve({ state: shellState, remedy: null, managed });
        if (cmd === 'person_public_key') return Promise.resolve(publicKey);
        if (cmd === 'person_sign_enroll') return Promise.resolve('ZW5yb2xs');
        return Promise.reject(new Error(`unknown command ${cmd}`));
      },
    },
  };
  w.fetch = w.window.fetch;
  net.__resetNetShimForTests();
});

afterAll(() => {
  key.__setEnrollPauseForTests(null);
  mock.module('./index', () => realIndex);
  mock.restore();
  w.fetch = realFetch;
  if (realWindow === undefined) delete w.window;
  else w.window = realWindow as Record<string, unknown>;
});

const wrappedFetch = () => w.window!.fetch as (input: RequestInfo | URL, init?: GestureInit) => Promise<Response>;

/** installNetShim also enrolls the person key under Tauri: let that finish, then start the record clean. */
async function install() {
  reserved = false; // the key enrolment the shim starts on its own is not under test here
  net.installNetShim();
  await new Promise((r) => setTimeout(r, 0));
  calls = [];
  invokes = [];
  reserved = true;
}

describe('the person signature on writes (Tauri)', () => {
  test('a POST with a body is signed on method, path with query and the sha256 of the body', async () => {
    await install();
    await wrappedFetch()('/api/tasks?x=1', { personGesture: true, method: 'post', body: '{"a":"è"}', headers: { 'X-Client-Id': 'tab-1' } });
    expect(calls[1]!.url).toBe(`${PROXY}/api/tasks?x=1`);
    expect(calls[1]!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
    expect(calls[1]!.headers.get('X-Client-Id')).toBe('tab-1');
    expect(invokes).toEqual([{ cmd: 'person_sign', args: { method: 'POST', path: '/api/tasks?x=1', bodyHash: sha('{"a":"è"}'), reason: 'Topics: approve POST /api/tasks' } }]);
  });

  test('a write with no body signs the hash of the empty string', async () => {
    await install();
    await wrappedFetch()('/api/tasks/1', { personGesture: true, method: 'DELETE' });
    expect(invokes).toEqual([{ cmd: 'person_sign', args: { method: 'DELETE', path: '/api/tasks/1', bodyHash: EMPTY_SHA, reason: 'Topics: approve DELETE /api/tasks/1' } }]);
  });

  test('the hash follows the bytes of binary and form bodies', async () => {
    await install();
    const bytes = new Uint8Array([1, 2, 3, 250]);
    await wrappedFetch()('/api/a', { personGesture: true, method: 'PUT', body: bytes });
    await wrappedFetch()('/api/b', { personGesture: true, method: 'PUT', body: bytes.buffer });
    await wrappedFetch()('/api/c', { personGesture: true, method: 'POST', body: new URLSearchParams({ q: 'a b', r: 'è' }) });
    expect(invokes.map((i) => i.args!.bodyHash)).toEqual([sha(bytes), sha(bytes), sha('q=a+b&r=%C3%A8')]);
  });

  test('a body that cannot be read ahead goes out unsigned and never asks the shell', async () => {
    await install();
    await wrappedFetch()('/api/upload', { personGesture: true, method: 'POST', body: new FormData() });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBeNull();
    expect(invokes).toEqual([]);
  });

  test('a Request passed as input is signed from its own method, url and body', async () => {
    await install();
    const request = new Request(`${PROXY}/api/items?z=9`, { method: 'PATCH', body: 'hello', headers: { 'X-Client-Id': 'tab-2' } });
    await wrappedFetch()(request, { personGesture: true });
    expect(calls[1]!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
    expect(calls[1]!.headers.get('X-Client-Id')).toBe('tab-2');
    expect(invokes).toEqual([{ cmd: 'person_sign', args: { method: 'PATCH', path: '/api/items?z=9', bodyHash: sha('hello'), reason: 'Topics: approve PATCH /api/items' } }]);
    // The shim read a clone: the request still carries its body.
    expect(await request.text()).toBe('hello');
  });

  test('a write the server does not reserve goes out once, unsigned, with no gesture', async () => {
    await install();
    reserved = false;
    await wrappedFetch()('/api/cards/1/approve', { personGesture: true, method: 'POST', body: '{}' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBeNull();
    expect(invokes).toEqual([]);
  });

  test('a refused write the app sent by itself comes back as it is: no question, no signature', async () => {
    await install();
    const autonomy = { method: 'PATCH', body: '{"autonomyLevel":"yolo"}' };
    expect((await net.apiFetch('/api/topics/1', autonomy)).status).toBe(403);
    expect((await wrappedFetch()('/api/topics/1', autonomy)).status).toBe(403);
    expect((await wrappedFetch()(new Request(`${PROXY}/api/topics/1`, autonomy))).status).toBe(403);
    expect(calls.map((c) => c.method)).toEqual(['PATCH', 'PATCH', 'PATCH']);
    expect(invokes).toEqual([]);
  });

  test('the desktop app can act as the person with a registered key, not without', async () => {
    const { personCanAct } = await import('./passkey');
    const server = (enrolled: boolean) => async () => new Response(JSON.stringify({ enrolled, accepted: false }));
    expect(await personCanAct(server(true))).toBe(true);
    expect(await personCanAct(server(false))).toBe(false);
  });

  /** @covers AGENT-PERMIT-01 */
  test('the desktop app can sign only with the key the server trusts, and finding out makes none', async () => {
    const { deviceCanSign } = await import('./passkey');
    // The server answers in time.
    key.__setEnrollPauseForTests(() => new Promise(() => {}));
    const fingerprint = await key.keyFingerprint(publicKey);
    const server = (state: unknown) => async () => new Response(JSON.stringify(state));
    // The protection switched off takes the write, and signs nothing.
    expect(await deviceCanSign(server({ enrolled: false, accepted: true }))).toBe(false);
    for (const state of ['missing', 'mismatch', 'keychain_error']) {
      shellState = state;
      expect(await deviceCanSign(server({ enrolled: true, fingerprint }))).toBe(false);
    }
    expect(invokes.some((i) => i.cmd === 'person_public_key')).toBe(false);
    shellState = 'ok';
    expect(await deviceCanSign(server({ enrolled: true, fingerprint: 'another' }))).toBe(false);
    expect(await deviceCanSign(server({ enrolled: true, fingerprint }))).toBe(true);
    expect(invokes.some((i) => i.cmd === 'person_sign')).toBe(false);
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
    await net.apiFetch('/api/chat/tool-response', { personGesture: true, method: 'POST', body: '{}' });
    expect(calls[1]!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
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
    await wrappedFetch()('/api/tasks', { personGesture: true, method: 'PATCH', body: 'x', headers: { 'X-Client-Id': 'tab-1' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('X-Topics-Person-Signature')).toBeNull();
    expect(calls[0]!.headers.get('X-Client-Id')).toBe('tab-1');
  });
});

describe('enrollPersonKey', () => {
  test('a 403 on enrolment publishes the need for the code, or for a channel when none is configured', async () => {
    const needs: Array<string | null> = [];
    const off = key.subscribeEnrollNeed((n) => needs.push(n?.kind ?? null));
    const refuse = (codeChannel: boolean) => async (_path: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Response('{}', { status: 403 }) : new Response(JSON.stringify({ enrolled: false, codeChannel }), { status: 200 });
    expect(await key.enrollPersonKey(refuse(true))).toBe(false);
    expect(await key.enrollPersonKey(refuse(false))).toBe(false);
    expect(await key.enrollPersonKey(async () => new Response('{}', { status: 200 }), '123456')).toBe(true);
    off();
    expect(needs).toEqual([null, 'code', null, 'no_channel', null]);
  });

  test('posts the public key with the interface mark', async () => {
    const sent: Array<{ path: string; init?: RequestInit }> = [];
    const ok = await key.enrollPersonKey(async (path, init) => { sent.push({ path, init }); return new Response('{}', { status: 200 }); });
    expect(ok).toBe(true);
    const post = sent.find((c) => c.init?.method === 'POST')!;
    expect(post.path).toBe('/api/person-key');
    expect((post.init?.headers as Record<string, string>)['X-Topics-Action-Origin']).toBe('interface');
    expect(JSON.parse(String(post.init?.body))).toEqual({ publicKey: 'cHVibGljLWtleQ==' });
  });

  test('the key the server already holds is not posted again', async () => {
    const fingerprint = await key.keyFingerprint(publicKey);
    expect(fingerprint).toBe(sha(Buffer.from(publicKey, 'base64')).slice(0, 16));
    const sent: string[] = [];
    const ok = await key.enrollPersonKey(async (_path, init) => { sent.push(init?.method ?? 'GET'); return new Response(JSON.stringify({ enrolled: true, fingerprint })); });
    expect(ok).toBe(true);
    expect(sent).toEqual(['GET']);
  });

  test('replacing another key sends <ts>.<nonce>.<signature> signed over enroll, key, ts and nonce', async () => {
    const bodies: Array<Record<string, string>> = [];
    await key.enrollPersonKey(async (_path, init) => {
      if (init?.method !== 'POST') return new Response(JSON.stringify({ enrolled: true, fingerprint: '0000000000000000' }));
      bodies.push(JSON.parse(String(init.body)));
      return new Response('{}', { status: 200 });
    });
    const enroll = invokes.find((i) => i.cmd === 'person_sign_enroll')!;
    const { ts, nonce, reason } = enroll.args as { ts: number; nonce: string; reason: string };
    expect(enroll.args!.publicKey).toBe(publicKey);
    expect(Number.isInteger(ts) && Math.abs(ts - Date.now()) < 5000).toBe(true);
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(reason).toBe(`Topics: register key ${await key.keyFingerprint(publicKey)}`);
    expect(bodies[0]).toEqual({ publicKey, replaceSignature: `${ts}.${nonce}.ZW5yb2xs` });
  });

  test('a fresh nonce at every replacement', async () => {
    const proofs = await Promise.all([key.replaceSignature(publicKey, 'ab'), key.replaceSignature(publicKey, 'ab')]);
    const nonces = proofs.map((p) => p!.split('.')[1]);
    expect(nonces[0]).not.toBe(nonces[1]);
  });

  test('the prompt line is one line of at most 80 characters', () => {
    expect(key.promptReason('Topics: approve POST\n/api/x')).toBe('Topics: approve POST /api/x');
    expect(key.promptReason('x'.repeat(200))).toHaveLength(80);
  });

  test('on macOS a refused key waits for the phone, asks again, and never asks for a code', async () => {
    publicKey = SE_KEY;
    const fingerprint = await key.keyFingerprint(SE_KEY);
    const needs: Array<string | null> = [];
    const off = key.subscribeEnrollNeed((n) => needs.push(n ? `${n.kind}:${n.fingerprint}` : null));
    let posts = 0;
    const paths: string[] = [];
    const ok = await key.enrollPersonKey(async (path, init) => {
      paths.push(path);
      if (init?.method !== 'POST') return new Response(JSON.stringify({ enrolled: true, fingerprint: '0000000000000000', codeChannel: true }));
      posts += 1;
      expect(JSON.parse(String(init.body))).toEqual({ publicKey: SE_KEY });
      return new Response('{}', { status: posts < 3 ? 403 : 200 });
    });
    off();
    expect(ok).toBe(true);
    expect(posts).toBe(3);
    expect(paths.includes('/api/person-key/code')).toBe(false);
    expect(invokes.some((i) => i.cmd === 'person_sign_enroll')).toBe(false);
    expect(needs).toEqual([null, `phone:${fingerprint}`, null]);
  });

  test('on macOS the wait for the phone ends after its window and says so', async () => {
    publicKey = SE_KEY;
    const realNow = Date.now;
    let clock = realNow();
    key.__setEnrollPauseForTests(async (ms) => { clock += ms; });
    Date.now = () => clock;
    try {
      let posts = 0;
      const ok = await key.enrollPersonKey(async (_path, init) => {
        if (init?.method === 'POST') posts += 1;
        return init?.method === 'POST' ? new Response('{}', { status: 403 }) : new Response(JSON.stringify({ enrolled: false }));
      });
      expect(ok).toBe(false);
      expect(posts).toBe(1 + Math.ceil(key.PHONE_WAIT.forMs / key.PHONE_WAIT.everyMs));
      const seen: Array<string | null> = [];
      key.subscribeEnrollNeed((n) => { seen.push(n?.kind ?? null); })();
      expect(seen).toEqual(['phone_expired']);
    } finally {
      Date.now = realNow;
    }
  });

  test('the phone approves a fingerprint with the interface mark', async () => {
    const sent: Array<{ path: string; init?: RequestInit }> = [];
    expect(await key.approvePersonKey(async (path, init) => { sent.push({ path, init }); return new Response('{}'); }, 'abcdef0123456789')).toBe(true);
    expect(sent[0]!.path).toBe('/api/person-key/approve');
    expect((sent[0]!.init?.headers as Record<string, string>)['X-Topics-Action-Origin']).toBe('interface');
    expect(JSON.parse(String(sent[0]!.init?.body))).toEqual({ fingerprint: 'abcdef0123456789' });
  });

  test('both approvals go out signed through the real shim, after the server asks', async () => {
    for (const [kind, path] of [[undefined, '/api/person-key/approve'], ['passkey', '/api/person-passkey/approve']] as const) {
      await install();
      expect(await key.approvePersonKey((p, init) => wrappedFetch()(p, init), 'abcdef0123456789', kind)).toBe(true);
      expect(calls.at(-1)!.url).toBe(`${PROXY}${path}`);
      expect(calls.at(-1)!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
    }
  });

  test('a new scheduled job goes out signed through the real shim, after the server asks', async () => {
    await install();
    const before = globalThis.fetch;
    w.fetch = w.window!.fetch;
    try {
      const { scheduledJobsApi } = await import('../scheduledJobs');
      await scheduledJobsApi.create({ name: 'n' } as never);
      expect(calls.at(-1)!.headers.get('X-Topics-Person-Signature')).toBe(SIGNED);
    } finally { w.fetch = before; }
  });

  /** A server that answers `status` to the question and records everything it is sent. */
  const server = (status: object, sent: string[] = []) => async (path: string, init?: RequestInit) => {
    sent.push(`${init?.method ?? 'GET'} ${path}`);
    return init?.method === 'POST' ? new Response('{}', { status: 403 }) : new Response(JSON.stringify(status));
  };
  const answersInTime = () => key.__setEnrollPauseForTests(() => new Promise(() => {}));

  test('a server with no key at start: nobody is asked, whether this app has a key or not', async () => {
    answersInTime();
    publicKey = SE_KEY;
    for (const state of ['ok', 'missing']) {
      shellState = state;
      invokes = [];
      const sent: string[] = [];
      const seen: Array<string | null> = [];
      const off = key.subscribeEnrollNeed((n) => seen.push(n?.kind ?? null));
      const verdict = await key.checkKeyAtStart(server({ enrolled: false }, sent));
      off();
      expect({ state, verdict, sent, seen: seen.slice(1) }).toEqual({ state, verdict: null, sent: ['GET /api/person-key'], seen: [] });
      // On macOS reading the public key MAKES one when there is none.
      if (state === 'missing') expect(invokes.some((i) => i.cmd === 'person_public_key')).toBe(false);
    }
  });

  test('at start a registered key that is not here, or is another one, is an alarm and asks nobody', async () => {
    answersInTime();
    publicKey = SE_KEY;
    const sent: string[] = [];
    expect(await key.checkKeyAtStart(server({ enrolled: true, fingerprint: '0000000000000000' }, sent))).toBe('mismatch');
    expect(await key.checkKeyAtStart(server({ enrolled: true, fingerprint: await key.keyFingerprint(SE_KEY) }, sent))).toBeNull();
    shellState = 'missing';
    expect(await key.checkKeyAtStart(server({ enrolled: true, fingerprint: '0000000000000000' }, sent))).toBe('missing');
    expect(sent.every((s) => s.startsWith('GET'))).toBe(true);
  });

  test('off macOS a first software key registers itself, unless somebody would be asked for a code', async () => {
    answersInTime();
    const sent: string[] = [];
    expect(await key.checkKeyAtStart(server({ enrolled: false, codeChannel: true }, sent))).toBeNull();
    expect(sent).toEqual(['GET /api/person-key']);
    await key.checkKeyAtStart(server({ enrolled: false, codeChannel: false }, sent));
    expect(sent.at(-1)).toBe('POST /api/person-key');
    key.dismissEnrollNeed();
  });

  test('a server that takes the request, or refuses it, and never says: a missing key stays an alarm', async () => {
    shellState = 'missing';
    for (const mute of [() => new Promise<Response>(() => {}), async () => { throw new Error('down'); }]) {
      let asked = 0;
      const verdict = await Promise.race([
        key.checkKeyAtStart(() => { asked += 1; return mute(); }),
        new Promise((r) => setTimeout(() => r('still waiting: the alarm never shows'), 1000)),
      ]);
      expect(verdict).toBe('missing');
      expect(asked).toBe(key.PHONE_WAIT.forMs / key.PHONE_WAIT.everyMs);
    }
  });

  test('a refused action offers the first key, and "Not now" holds for ten minutes', async () => {
    answersInTime();
    const seen: Array<string | null> = [];
    const off = key.subscribeEnrollNeed((n) => seen.push(n?.kind ?? null));
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      key.dismissEnrollNeed(); // whatever an earlier test left on
      clock += key.NOT_NOW_MS;
      expect(await key.offerFirstKey(server({ enrolled: true }))).toBe(false);
      expect(seen.at(-1)).toBeNull();
      expect(await key.offerFirstKey(server({ enrolled: false }))).toBe(true);
      expect(seen.at(-1)).toBe('first_key');
      key.dismissEnrollNeed();
      clock += key.NOT_NOW_MS - 1;
      expect(await key.offerFirstKey(server({ enrolled: false }))).toBe(true);
      expect(seen.at(-1)).toBeNull();
      clock += 1;
      await key.offerFirstKey(server({ enrolled: false }));
      expect(seen.at(-1)).toBe('first_key');
    } finally {
      Date.now = realNow;
      key.dismissEnrollNeed();
      off();
    }
  });

  test('an offer goes away once a key is registered elsewhere, and only then', async () => {
    answersInTime();
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * key.NOT_NOW_MS;
    const seen: Array<string | null> = [];
    const off = key.subscribeEnrollNeed((n) => { seen.push(n?.kind ?? null); });
    try {
      await key.offerFirstKey(server({ enrolled: false }));
      await key.dropOfferIfRegistered(server({ enrolled: false }));
      expect(seen.at(-1)).toBe('first_key');
      await key.dropOfferIfRegistered(server({ enrolled: true }));
      expect(seen.at(-1)).toBeNull();
      const sent: string[] = [];
      await key.dropOfferIfRegistered(server({ enrolled: true }, sent));
      expect(sent).toEqual([]);
    } finally {
      off();
      Date.now = realNow;
    }
  });

  test('closing the registration stops asking the phone, and nothing comes back', async () => {
    publicKey = SE_KEY;
    const sent: string[] = [];
    let turns = 0;
    key.__setEnrollPauseForTests(async () => { if (++turns === 3) key.dismissEnrollNeed(); });
    expect(await key.enrollPersonKey(server({ enrolled: false }, sent))).toBe(false);
    expect(sent.filter((s) => s.startsWith('POST'))).toHaveLength(3);
    const seen: Array<string | null> = [];
    key.subscribeEnrollNeed((n) => { seen.push(n?.kind ?? null); })();
    expect(seen).toEqual([null]);
  });

  describe('closing the registration at any point', () => {
    const realNow = Date.now;
    let clock = 0;
    /** What the page was told since the last close. */
    let told: Array<string | null> = [];
    let off = () => {};
    const close = () => { key.dismissEnrollNeed(); told = []; };
    beforeEach(() => {
      publicKey = SE_KEY;
      clock = realNow();
      Date.now = () => clock;
      // A turn of the wait costs no real time, and still brings its deadline nearer.
      key.__setEnrollPauseForTests(async (ms) => { clock += ms; });
      off = key.subscribeEnrollNeed((n) => { told.push(n?.kind ?? null); });
      close();
    });
    afterEach(() => {
      key.dismissEnrollNeed();
      off();
      Date.now = realNow;
    });

    /** A server with no key. `onGet` and `onPost(n)` run while that request is in flight. */
    const phoneServer = (on: { get?: () => void | Promise<void>; post?: (n: number) => number | void }) => {
      const seen = { posts: 0 };
      const send = async (_path: string, init?: RequestInit) => {
        if (init?.method !== 'POST') {
          await on.get?.();
          return new Response('{"enrolled":false}');
        }
        seen.posts += 1;
        return new Response('{}', { status: on.post?.(seen.posts) ?? 403 });
      };
      return { seen, send };
    };
    /** Closed means closed: nothing told since, and the next refusal offers the key again once "Not now" is over. */
    const offersAgain = async () => {
      expect(told.filter(Boolean)).toEqual([]);
      clock += key.NOT_NOW_MS;
      answersInTime();
      await key.offerFirstKey(async () => new Response('{"enrolled":false}'));
      expect(told.at(-1)).toBe('first_key');
    };

    test('while it reads the state: no POST leaves', async () => {
      const { seen, send } = phoneServer({ get: close });
      expect(await key.enrollPersonKey(send)).toBe(false);
      expect(seen.posts).toBe(0);
      await offersAgain();
    });

    test('while the first POST is in flight: no other POST follows', async () => {
      const { seen, send } = phoneServer({ post: () => close() });
      expect(await key.enrollPersonKey(send)).toBe(false);
      expect(seen.posts - 1).toBe(0);
      await offersAgain();
    });

    test('while the POST that is accepted is in flight: the outcome is the true one', async () => {
      for (const accepted of [1, 2]) {
        const { seen, send } = phoneServer({ post: (n) => { if (n !== accepted) return 403; close(); return 200; } });
        expect(await key.enrollPersonKey(send)).toBe(true);
        expect(seen.posts - accepted).toBe(0);
        expect(told.filter(Boolean)).toEqual([]);
      }
    });

    test('the phone approves after the close: the key is not installed behind it', async () => {
      const { seen, send } = phoneServer({ post: (n) => { if (n === 1) { close(); return 403; } return 200; } });
      expect(await key.enrollPersonKey(send)).toBe(false);
      expect(seen.posts - 1).toBe(0);
      await offersAgain();
    });

    test('closed and opened again, or pressed twice: only the last attempt is alive', async () => {
      const whole = 1 + key.PHONE_WAIT.forMs / key.PHONE_WAIT.everyMs;
      for (const closes of [true, false]) {
        let release = () => {};
        const held = new Promise<void>((r) => { release = r; });
        const first = phoneServer({ get: () => held });
        const second = phoneServer({ get: () => release() });
        const old = key.enrollPersonKey(first.send);
        await new Promise((r) => setTimeout(r, 0));
        if (closes) close();
        const live = key.enrollPersonKey(second.send);
        expect(await Promise.all([old, live])).toEqual([false, false]);
        expect({ closes, first: first.seen.posts, second: second.seen.posts }).toEqual({ closes, first: 0, second: whole });
        expect(told.at(-1)).toBe('phone_expired');
        close();
      }
    });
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
