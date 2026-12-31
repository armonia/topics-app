/** @covers AGENTS-NOW-01, AGENTS-NOW-03 */
import { describe, expect, test } from 'bun:test';
import { inSight, switchOnOrder } from '../components/Agents/nowOrder';
import { isCheckRed } from '../state/agentsBeside';
import { asksOf, automationsNeed, jobsOnBell } from './agentsNeed';
import { hubLook } from './automationFaults';
import type { AutomationItem } from './automationList';
import { NO_HUB, bellLayout, type BellCard, type BellOpenQuestion } from './bellGroups';
import type { InboxItem } from './inboxModel';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-31T05:00:00.000Z');
const waiting = (kind: InboxItem['kind'], id: string, over: Partial<InboxItem> = {}): InboxItem => ({
  subject: `${kind}:${id}`, kind, id, title: id, project: null, since: NOW - HOUR, tier: 'needs-you', reason: 'question', detail: null, unread: 0,
  seen: {} as InboxItem['seen'], url: null, permission: null, ...over,
});
const card = (id: string, over: Partial<BellCard> = {}): BellCard => ({ id, text: `Card ${id}`, status: 'review', archived: false, reviewAt: null, ...over });
const question = (id: string, topicId: string, text: string): BellOpenQuestion => ({
  question: { id, topicId, question: text, options: [], createdAt: '2026-12-31T04:00:00.000Z' }, chatName: `Chat ${topicId}`, sessionKey: `topic:${topicId}`,
});

describe('what the agents ask you, from the bell', () => {
  const layout = bellLayout({
    now: NOW, hub: NO_HUB,
    model: {
      waiting: [waiting('chat', 'prices', { detail: 'Do I publish the prices tonight?' }), waiting('job', 'to-switch-on', { reason: 'approval' as InboxItem['reason'] })],
      finished: [waiting('job', 'broken-round', { tier: 'error', reason: null })],
    },
    cards: [card('asks', { humanAsk: 'Which of the two logos?', waitOnPerson: { reason: 'question' } as unknown as BellCard['waitOnPerson'], reviewPlace: { section: 'you', reason: { vars: { question: 'Which of the two logos?' } } } as unknown as BellCard['reviewPlace'] })],
    openQuestions: [question('q1', 'site', 'Keep the old address?')],
  });

  test('one row per question, with who asks and where it opens; an automation is not a question', () => {
    const asks = asksOf(layout);
    expect(asks.map((a) => [a.question, a.from]).sort()).toEqual([
      ['Do I publish the prices tonight?', 'prices'], ['Keep the old address?', 'Chat site'], ['Which of the two logos?', 'Card asks'],
    ]);
    expect(asks.find((a) => a.from === 'Card asks')!.opens).toEqual({ kind: 'card', id: 'asks' });
    expect(asks.find((a) => a.from === 'Chat site')!.opens).toEqual({ kind: 'subject', subject: 'topic:site', title: 'Chat site' });
  });

  test('the automations on the bell are counted once, whoever else lists them', () => {
    expect(jobsOnBell(layout).sort()).toEqual(['broken-round', 'to-switch-on']);
    expect(automationsNeed(['a', 'b'], { count: 3, jobIds: ['b'] }, 99)).toBe(4);
    // Before the list of the hub is read, its own count stands.
    expect(automationsNeed(['a'], null, 4)).toBe(5);
  });

  test('the hub’s list is counted by the rule of the page: what recovered is out, what works never counts', () => {
    const at = (h: number) => NOW - h * HOUR;
    const one = (key: string, level: string, runs: [number, string][], since: number | null) => ({ key, provider: 'jarvis', title: key, level, since, last: { at: runs[0]?.[0] ?? null, outcome: runs[0]?.[1] ?? null }, history: runs.map(([when, outcome]) => ({ at: when, outcome })) });
    const cards = [one('cron:bad', 'rotto', [[at(1), 'error']], at(1)), one('cron:back', 'te', [[at(1), 'ok'], [at(2), 'error']], at(200)), one('cron:vote', 'te', [], null)];
    const raw = { cards: Object.fromEntries(cards.map((c) => [c.key, c])), needsYou: cards.slice(1), broken: cards.slice(0, 1), groups: [{ cards: [one('cron:fine', 'va', [[at(1), 'ok']], null)] }] };
    expect(hubLook(raw)).toEqual({ count: 2, jobIds: ['vote', 'bad'] });
    // A source that does not answer is a row of the page too.
    const sources = [{ name: 'github', label: 'GitHub', ok: false, at: null, pending: false, note: '?' }, { name: 'mac', label: 'Mac', ok: true, at: NOW, pending: false, note: null }];
    expect(hubLook({ ...raw, footer: { sources } }).count).toBe(3);
  });
});

describe('the order of «Needs you»', () => {
  const dated = (id: string, at: string | null) => ({ id, job: { schedule: at ? { kind: 'at', at } : { kind: 'cron', expr: '0 8 * * *', tz: 'UTC' } } }) as unknown as AutomationItem;

  test('what expires within a day comes out, nearest first; a date gone by goes last', () => {
    const order = switchOnOrder([dated('daily', null), dated('ten', '2026-12-31T09:00:00.000Z'), dated('next-year', '2027-12-20T08:00:00.000Z'), dated('gone', '2026-12-30T09:00:00.000Z'), dated('seven', '2026-12-31T06:30:00.000Z')], NOW);
    expect([order.soon, order.later, order.passed].map((list) => list.map((i) => i.id))).toEqual([['seven', 'ten'], ['daily', 'next-year'], ['gone']]);
  });

  test('twenty questions leave in sight one that expires and the rest to switch on', () => {
    const asks = Array.from({ length: 20 }, (_, i) => `q${i}`);
    expect(inSight(asks, ['due1', 'due2'], ['group']).slice(0, 5)).toEqual(['q0', 'q1', 'q2', 'due1', 'group']);
    expect(inSight(asks, ['due1', 'due2'], ['group'])).toHaveLength(23);
    expect(inSight(['q0'], ['due1', 'due2', 'due3'], ['group'])).toEqual(['q0', 'due1', 'due2', 'due3', 'group']);
    expect(inSight(asks, [], []).slice(0, 5)).toEqual(asks.slice(0, 5));
  });
});

test('the self-check counts when it is red or stopped, never before its first round', () => {
  expect([{ state: 'live', voices: [{ red: true }] }, { state: 'live', voices: [{ red: false }] }, { state: 'stale', voices: [] }, { state: 'waiting', voices: [{ red: true }] }, null].map(isCheckRed)).toEqual([true, false, true, false, false]);
});
