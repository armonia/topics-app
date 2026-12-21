import { describe, expect, test } from 'bun:test';
import { connectionsApi } from './apiConnections';

// CONN-05: the answer is the person's, so it must carry the interface mark the server reads.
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
