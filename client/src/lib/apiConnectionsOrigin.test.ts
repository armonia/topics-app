import { describe, expect, test } from 'bun:test';
import { ApiError } from './apiBase';
import { connectionsApi, needsSignature } from './apiConnections';
/**
 * The answer is the person's, so it must carry the interface mark the server reads.
 * @covers CONN-05
 */
describe('connectionsApi.answer', () => {
  test('sends X-Topics-Action-Origin: interface', async () => {
    let seen: RequestInit | undefined;
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ request: { id: 'r', status: 'approved' }, connection: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      await connectionsApi.answer('r', 'approve');
    } finally {
      globalThis.fetch = real;
    }
    expect(new Headers(seen?.headers).get('X-Topics-Action-Origin')).toBe('interface');
  });
});

// @covers CONN-06
// Adding a row and renewing it carry the interface mark too.
describe('connectionsApi add and renew', () => {
  const calls: Array<[string, () => Promise<unknown>]> = [
    ['add', () => connectionsApi.add({ name: 'n', kind: 'cli-token', checkCommand: ['true'], renewCommand: ['true'] })],
    ['renew', () => connectionsApi.renew('c')],
  ];
  for (const [name, call] of calls) {
    test(`${name} sends the interface mark and asks for the signature when refused`, async () => {
      let seen: (RequestInit & { personGesture?: true }) | undefined;
      const real = globalThis.fetch;
      globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        seen = init;
        return new Response(JSON.stringify({ connection: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;
      try {
        await call();
      } finally {
        globalThis.fetch = real;
      }
      expect(new Headers(seen?.headers).get('X-Topics-Action-Origin')).toBe('interface');
      expect(seen?.personGesture).toBe(true);
    });
  }
});

// @covers CONN-06
describe('needsSignature', () => {
  test('is true for a person_only refusal only', () => {
    expect(needsSignature(new ApiError(403, 'x', { code: 'person_only' }))).toBe(true);
    expect(needsSignature(new ApiError(400, 'x'))).toBe(false);
  });
});
