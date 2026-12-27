import { describe, expect, test } from 'bun:test';
import { commandRunsApi } from './apiCommandRuns';

// @covers CHAT-RUN-06
// On a Mac the Run itself is refused without the person's signature: the app has to ask for it.
describe('commandRunsApi.start', () => {
  test('sends the interface mark and asks for the signature when refused', async () => {
    let seen: (RequestInit & { personGesture?: true }) | undefined;
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ runId: 'r' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      await commandRunsApi.start('s', { messageId: 'm', blockKey: 0, command: 'sudo id' });
    } finally {
      globalThis.fetch = real;
    }
    expect(new Headers(seen?.headers).get('X-Topics-Action-Origin')).toBe('interface');
    expect(seen?.personGesture).toBe(true);
  });
});
