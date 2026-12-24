import { describe, expect, test } from 'bun:test';
import { connectionsApi } from './apiConnections';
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
// Adding a row and renewing it are the person's too: without the mark the server answers 403.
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
