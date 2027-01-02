/**
 * The PWA signs reserved actions with the phone passkey (card b08e24b5).
 *
 * @covers PERSON-SIG-12
 * @covers PERSON-GESTURE-01
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { __resetPasskeyCacheForTests, __setPasskeyPauseForTests, deviceCanSign, fromBase64url, passkeyHeader, personCanAct, registerPasskey, toBase64url } from './passkey';
import { apiFetch } from './net';

const g = globalThis as unknown as Record<string, unknown>;
const saved = { navigator: g.navigator, location: g.location, fetch: g.fetch };
let getCalls: Array<{ publicKey: { challenge: ArrayBuffer } }> = [];

beforeEach(() => {
  getCalls = [];
  __resetPasskeyCacheForTests();
  g.location = { hostname: 'phone.example' };
  g.navigator = {
    credentials: {
      get: async (opts: { publicKey: { challenge: ArrayBuffer } }) => {
        getCalls.push(opts);
        return {
          rawId: new Uint8Array([1, 2, 3]).buffer,
          response: {
            authenticatorData: new Uint8Array([4]).buffer,
            clientDataJSON: new Uint8Array([5]).buffer,
            signature: new Uint8Array([6]).buffer,
          },
        };
      },
    },
  };
});
afterEach(() => {
  g.navigator = saved.navigator;
  g.location = saved.location;
  g.fetch = saved.fetch;
});

const refusal = () => new Response(JSON.stringify({ code: 'person_only' }), { status: 403 });
const list = (n: number) =>
  new Response(JSON.stringify({ passkeys: Array.from({ length: n }, () => ({ credentialId: 'AQID', rpId: 'phone.example' })) }));

function fakeSend(personOnly: boolean, passkeys: number) {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const send = async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    if (path === '/api/person-passkey') return list(passkeys);
    return personOnly ? refusal() : new Response('{}', { status: 200 });
  };
  g.fetch = send;
  return { calls };
}

describe('passkey header', () => {
  test('has 6 parts and the challenge is sha256 of the payload', async () => {
    const header = await passkeyHeader('post', '/api/x?a=1', new Uint8Array(0), [{ credentialId: 'AQID', rpId: 'h' }]);
    const parts = header!.split('.');
    expect(parts).toHaveLength(6);
    expect(parts[1]).toMatch(/^[0-9a-f]{32}$/);
    const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const payload = `v2\nPOST\n/api/x?a=1\n${emptyHash}\n${parts[0]}\n${parts[1]}`;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)));
    expect(toBase64url(new Uint8Array(getCalls[0]!.publicKey.challenge))).toBe(toBase64url(digest));
    expect(fromBase64url(parts[2]!)).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe('apiFetch on the phone', () => {
  test('retries once on person_only with the header', async () => {
    const { calls } = fakeSend(true, 1);
    const res = await apiFetch('/api/x', { personGesture: true, method: 'POST', body: '{}' });
    const writes = calls.filter((c) => c.path === '/api/x');
    expect(writes).toHaveLength(2);
    expect(new Headers(writes[1]!.init?.headers).get('X-Topics-Passkey')!.split('.')).toHaveLength(6);
    expect(res.status).toBe(403);
  });

  test('does not retry on other answers', async () => {
    const { calls } = fakeSend(false, 1);
    await apiFetch('/api/x', { personGesture: true, method: 'POST' });
    expect(calls).toHaveLength(1);
    const other = async () => new Response(JSON.stringify({ code: 'nope' }), { status: 403 });
    let n = 0;
    g.fetch = async () => { n++; return other(); };
    await apiFetch('/api/x', { personGesture: true });
    expect(n).toBe(1);
  });

  test('a write the person did not ask for is refused in silence', async () => {
    const { calls } = fakeSend(true, 1);
    const res = await apiFetch('/api/x', { method: 'POST', body: '{}' });
    expect(res.status).toBe(403);
    expect(calls.map((c) => c.path)).toEqual(['/api/x']);
    expect(getCalls).toHaveLength(0);
  });

  test('no retry without registered passkeys', async () => {
    const { calls } = fakeSend(true, 0);
    const res = await apiFetch('/api/x', { personGesture: true, method: 'POST' });
    expect(calls.filter((c) => c.path === '/api/x')).toHaveLength(1);
    expect(res.status).toBe(403);
    expect(getCalls).toHaveLength(0);
  });
});

describe('personCanAct', () => {
  const server = (state: unknown, passkeys = 0) => async (path: string) =>
    path === '/api/person-passkey' ? list(passkeys) : new Response(JSON.stringify(state), { status: 200 });

  test('yes when the server would take the write as it is', async () => {
    expect(await personCanAct(server({ enrolled: false, accepted: true }))).toBe(true);
  });

  test('yes with a passkey of this device, no without', async () => {
    expect(await personCanAct(server({ enrolled: false, accepted: false }, 1))).toBe(true);
    __resetPasskeyCacheForTests();
    // The Mac's key signs nothing from a browser.
    expect(await personCanAct(server({ enrolled: true, accepted: false }, 0))).toBe(false);
  });

  test('no when the server does not say it', async () => {
    expect(await personCanAct(server({ enrolled: false }))).toBe(false);
    expect(await personCanAct(async () => { throw new Error('down'); })).toBe(false);
  });
});

/** @covers AGENT-PERMIT-01 */
describe('deviceCanSign', () => {
  test('only with a passkey of this address: a server that asks for no signature is not enough', async () => {
    const server = (passkeys: unknown[]) => async (path: string) =>
      new Response(JSON.stringify(path === '/api/person-passkey' ? { passkeys } : { enrolled: true, accepted: true }));
    expect(await deviceCanSign(server([]))).toBe(false);
    __resetPasskeyCacheForTests();
    expect(await deviceCanSign(server([{ credentialId: 'AQID', rpId: 'other.example' }]))).toBe(false);
    __resetPasskeyCacheForTests();
    expect(await deviceCanSign(server([{ credentialId: 'AQID', rpId: 'phone.example' }]))).toBe(true);
    __resetPasskeyCacheForTests();
    expect(await deviceCanSign(async () => { throw new Error('down'); })).toBe(false);
  });
});

describe('registerPasskey', () => {
  afterEach(() => __setPasskeyPauseForTests(null));

  test('shows the fingerprint and asks again until the Mac has approved', async () => {
    __setPasskeyPauseForTests(async () => {});
    g.navigator = { credentials: { create: async () => ({ rawId: new Uint8Array([1]).buffer, response: { getPublicKey: () => new Uint8Array([2]).buffer, clientDataJSON: new Uint8Array([3]).buffer } }) } };
    const bodies: unknown[] = [];
    const shown: string[] = [];
    const send = async (_path: string, init?: RequestInit) => {
      bodies.push(init?.body);
      return bodies.length < 3
        ? new Response(JSON.stringify({ code: 'awaiting_approval', fingerprint: '0123456789abcdef' }), { status: 403 })
        : new Response('{}', { status: 200 });
    };
    expect(await registerPasskey(send, (f) => shown.push(f))).toBe('registered');
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(1);
    expect(shown).toEqual(['0123456789abcdef', '0123456789abcdef']);
  });
});
