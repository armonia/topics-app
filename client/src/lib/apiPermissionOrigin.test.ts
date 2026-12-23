/**
 * The permission panel's decision carries the interface origin.
 *
 * allow_always and allow_free loosen a guard, so the server takes them only
 * from the person's interface. Without the header the server answers 403 and
 * the request stays pending.
 *
 * @covers PERSON-SIG-09
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chatApi } from './apiChat';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function headerOf(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe('permissionResponse · interface origin', () => {
  for (const decision of ['allow_always', 'allow_free'] as const) {
    test(`${decision} sends X-Topics-Action-Origin: interface`, async () => {
      let seen: RequestInit | undefined;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        seen = init;
        return new Response(JSON.stringify({ ok: true, decidedAt: 'now' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      await chatApi.permissionResponse('sk', 'tc1', decision as never);
      expect(headerOf(seen, 'X-Topics-Action-Origin')).toBe('interface');
    });
  }
});
