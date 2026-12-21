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
