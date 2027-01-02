/** @covers AGENTS-NOW-01, AGENTS-NOW-03 */
// The bell takes the person rule from the chunk it is loaded in: here it is simply in.
import './personWait';
import { describe, expect, test } from 'bun:test';
import { inSight, switchOnOrder } from '../components/Agents/nowOrder';
import { isCheckRed } from '../state/agentsBeside';
import { asksOf, isDueSoon, jobsOnBell } from './agentsNeed';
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
    cards: [card('asks', { humanAsk: 'Which of the two logos?', humanAskClass: 'visual', waitOnPerson: { reason: 'question' } as unknown as BellCard['waitOnPerson'], reviewPlace: { section: 'you', reason: { key: 'board.review.ask.question', vars: { question: 'Which of the two logos?' } }, lands: false } })],
    openQuestions: [question('q1', 'site', 'Keep the old address?')],
  });

  test('one row per question of a chat; an automation and a card are not among them', () => {
    const asks = asksOf(layout);
    expect(asks.map((a) => [a.question, a.from]).sort()).toEqual([['Do I publish the prices tonight?', 'prices'], ['Keep the old address?', 'Chat site']]);
    expect(asks.find((a) => a.from === 'Chat site')!.opens).toEqual({ kind: 'subject', subject: 'topic:site', title: 'Chat site' });
  });

  test('a card is the Board’s in every way the bell lists it: in review, stopped, or asking while it works', () => {
    const asked = question('q2', 'site', 'Do you want it blue or green?');
    const asking = { ...asked, question: { ...asked.question, class: 'visual' as const }, card: { id: 'c1', projectId: 'p1' } };
    // The bell counts a card by the board's own list, so both are in it.
    const working = [
      card('stopped', { status: 'in_progress', humanAskClass: 'irreversible', waitOnPerson: { reason: 'question', detail: 'May I delete the old copies?' } }),
      card('c1', { status: 'in_progress', waitOnPerson: { reason: 'question', detail: 'Do you want it blue or green?' }, openQuestions: [{ question: 'Do you want it blue or green?' }] }),
    ];
    const cards = bellLayout({ now: NOW, hub: NO_HUB, model: { waiting: [waiting('card', 'stopped', { detail: 'May I delete the old copies?' })], finished: [] }, cards: working, openQuestions: [asking] });
    expect(cards.total).toBe(2);
    expect(asksOf(cards)).toEqual([]);
  });

  test('the automations of the bell, by id', () => {
    expect(jobsOnBell(layout).sort()).toEqual(['broken-round', 'to-switch-on']);
  });

  test('due soon is within a day, not after it and not before now', () => {
    const at = (hours: number) => isDueSoon({ kind: 'at', at: new Date(NOW + hours * HOUR).toISOString() }, NOW);
    expect([-1, 0, 23, 24].map(at)).toEqual([false, true, true, false]);
    expect(isDueSoon({ kind: 'every', minutes: 5 }, NOW)).toBe(false);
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
    expect(inSight(asks, ['due1', 'due2'], ['group'], 5).slice(0, 5)).toEqual(['q0', 'q1', 'q2', 'due1', 'group']);
    expect(inSight(asks, ['due1', 'due2'], ['group'], 5)).toHaveLength(23);
    expect(inSight(['q0'], ['due1', 'due2', 'due3'], ['group'], 5)).toEqual(['q0', 'due1', 'due2', 'due3', 'group']);
    expect(inSight(asks, [], [], 5).slice(0, 5)).toEqual(asks.slice(0, 5));
    // The row of the cards takes the place of one.
    expect(inSight(asks, ['due1', 'due2'], ['group'], 4).slice(0, 4)).toEqual(['q0', 'q1', 'due1', 'group']);
  });
});

test('the self-check counts when it is red or stopped, never before its first round', () => {
  expect([{ state: 'live', voices: [{ red: true }] }, { state: 'live', voices: [{ red: false }] }, { state: 'stale', voices: [] }, { state: 'waiting', voices: [{ red: true }] }, null].map(isCheckRed)).toEqual([true, false, true, false, false]);
});
