/**
 * The server takes the answers to the weekly brake from the person only, so the
 * app sends them as the person's, and a refusal for want of the person says so
 * instead of blaming the network.
 *
 * @covers USAGE-33
 */
import { afterEach, describe, expect, test } from 'bun:test';
import EN from '../lib/i18n-en';
import IT from '../lib/i18n-it';
import type { WeeklyBudgetRow } from '../../../shared/usage-shapes';
import { answerWeeklyBudget, capSteps, isRaiseExpiring, WEEKLY_ANSWER_ERROR } from './useWeeklyBudgets';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Answers every POST with `post()`, and the read-back with an empty list; returns the POSTs' headers. */
function serve(post: () => Response): Headers[] {
  const posts: Headers[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== 'POST') return new Response(JSON.stringify({ projects: [] }));
    posts.push(new Headers(init.headers));
    return post();
  }) as typeof fetch;
  return posts;
}

describe('answerWeeklyBudget', () => {
  test('the answer carries the interface mark', async () => {
    const posts = serve(() => new Response('{"ok":true}'));
    expect(await answerWeeklyBudget('acme', 'raise', 15)).toBe('ok');
    expect(posts.map((h) => h.get('X-Topics-Action-Origin'))).toEqual(['interface']);
  });

  test('a person_only refusal is told apart from a failure', async () => {
    serve(() => new Response('{"code":"person_only"}', { status: 403 }));
    expect(await answerWeeklyBudget('acme', 'continue')).toBe('person_only');
    serve(() => new Response('{"error":"owner only"}', { status: 403 }));
    expect(await answerWeeklyBudget('acme', 'continue')).toBe('failed');
    globalThis.fetch = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await answerWeeklyBudget('acme', 'continue')).toBe('failed');
  });

  test('its text says what to do, in both languages', () => {
    const key = WEEKLY_ANSWER_ERROR.person_only;
    expect(key).not.toBe(WEEKLY_ANSWER_ERROR.failed);
    expect(IT[key]).toContain('firma');
    expect(EN[key]).toContain('signature');
  });
});

/** @covers USAGE-CAP-ANYTIME-01 */
describe('the cap before it is reached', () => {
  const now = Date.UTC(2026, 0, 10, 12);
  const row = (raisedUntil: number | null, capPct = 45) => ({ raisedUntil, capPct, baseCapPct: 10 }) as WeeklyBudgetRow;
  const hours = (n: number) => now + n * 3_600_000;

  test('a raised cap asks in its last day, not before and not after', () => {
    expect([null, hours(25), hours(23), hours(-1)].map((until) => isRaiseExpiring(row(until), now))).toEqual([false, false, true, false]);
    expect(isRaiseExpiring(row(hours(23), 5), now)).toBe(false);
  });

  test('the cap in force is always among the ones offered', () => {
    expect(capSteps(20)).toEqual([5, 10, 20, 30, 50, 75, 100]);
    expect(capSteps(45)).toEqual([5, 10, 20, 30, 45, 50, 75, 100]);
  });

  test('keeping a raise for next week is a raise that says so', async () => {
    const sent: unknown[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') sent.push([String(url).split('/').slice(-2), JSON.parse(String(init.body))]);
      return new Response(JSON.stringify({ projects: [] }));
    }) as typeof fetch;
    await answerWeeklyBudget('acme', 'renew', 45);
    await answerWeeklyBudget('acme', 'raise', 30);
    expect(sent).toEqual([[['acme', 'raise'], { pct: 45, renew: true }], [['acme', 'raise'], { pct: 30 }]]);
  });
});
