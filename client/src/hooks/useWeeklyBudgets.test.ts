/**
 * The server takes the answers to the weekly brake from the person only, so the
 * app has to send them as the person's.
 *
 * @covers USAGE-33
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { answerWeeklyBudget } from './useWeeklyBudgets';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe('answerWeeklyBudget', () => {
  test('the answer carries the interface mark', async () => {
    const posts: Headers[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(new Headers(init.headers));
      return new Response(JSON.stringify({ projects: [] }));
    }) as typeof fetch;
    expect(await answerWeeklyBudget('zenocms', 'raise', 15)).toBe(true);
    expect(posts.map((h) => h.get('X-Topics-Action-Origin'))).toEqual(['interface']);
  });
});
