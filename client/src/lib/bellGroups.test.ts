/**
 * The bell's groups: which rows go where, in which order, and what the button
 * counts. Inputs are the hub's own shapes, trimmed, with placeholder names.
 * @covers HUBBR-06
 * @covers HUBBR-07
 * @covers LEAK-06
 */
// The bell takes the person rule from the chunk it is loaded in: here it is simply in.
import './personWait';
import { describe, expect, test } from 'bun:test';
import { NO_HUB, bellLayout, bellSum, bellTone, numberWords, type BellCard, type BellEntry, type BellOpenQuestion, liveBellHub, questionsOfCards, questionsOfLiveChats } from './bellGroups';
import { bellTimeLabel } from './bellTime';
import { accountNotes } from './proxyEvents';
import { accountEvents, contradictions, diaryForHistory, type WaitingItem } from './hubSystem';
import { automationWaitsOf } from './hubGates';
import { inboxModel, markAllSeenItems, type InboxItem } from './inboxModel';
import type { CardReviewPlace } from '../../../shared/review-place-field';
import type { HubLiveState } from '../state/hubLive';

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function topicsItem(subject: string, since: number, tier: InboxItem['tier'] = 'needs-you'): InboxItem {
  return {
    subject, kind: 'chat', id: subject, title: subject, project: 'acme-web', since, tier, reason: tier === 'needs-you' ? 'question' : null,
    detail: null, unread: 0, seen: { subject, epoch: 1 } as InboxItem['seen'], url: null, permission: null,
  };
}

function hubItem(id: string, since: number, due: number | null = null): WaitingItem {
  return { id, kind: 'decisione', title: id, why: null, link: null, automationKey: null, place: null, from: null, due, since };
}

const LIVE: HubLiveState = {
  attesa: { at: 1, data: { items: [{ id: 'spend', tipo: 'spesa', title: 'Move studio-x to the Launch plan', at: NOW - 2 * HOUR, due: NOW + HOUR }] } },
  services: { at: 1, data: { services: [
    { id: 'ok', name: 'Hub', state: 'vivo', problem: null },
    { id: 'off', name: 'Router', state: 'spento', problem: null },
    { id: 'wait', name: 'Free router', state: 'in attesa', problem: null },
    { id: 'docs', name: 'Docs index', state: 'vivo', problem: 'non ascolta su :3342' },
  ] } },
  pace: { at: 1, data: [
    { provider: 'claude', account: 'a', active: true, used: 92, fiveHour: null },
    { provider: 'codex', account: 'b', active: true, used: 85, fiveHour: null },
  ] },
  alerts: { at: 1, data: { firing: [
    { id: 'project:studio-x', subject: 'studio-x', source: 'soglia-progetto', message: 'studio-x: 78% della settimana, budget 60%' },
    { id: 'muse:pace', subject: 'Muse pace', source: 'ritmo-muse', message: 'Ritmo Muse: usato 72%, atteso 43%' },
  ] } },
  automations: { at: 1, data: { needsYou: 0, broken: 2, ok: 80, runsToday: 400 } },
};

type Input = Parameters<typeof bellLayout>[0];
const layout = (input: Partial<Input> = {}) => bellLayout({ model: { waiting: [], finished: [] }, hub: NO_HUB, cards: [], now: NOW, ...input });
const keys = (entries: readonly BellEntry[]) => entries.map((e) => e.key);
const all = (l: ReturnType<typeof layout>) => [...l.top, ...l.groups.flatMap((g) => g.entries)];
const DAY = 24 * HOUR;
/** The server's answer for a card: the person's when its question is one a person owns. */
const placeFor = (askClass: string | undefined): CardReviewPlace => askClass && !['technical', 'system'].includes(askClass)
  ? { section: 'you', reason: { key: 'board.review.ask.question', vars: {} }, lands: true }
  : { section: 'moving', at: { key: 'board.review.at.checks' }, lands: true };
const card = (id: string, humanAskClass: string | undefined, extra: Partial<BellCard> = {}): BellCard => ({
  reviewPlace: placeFor(humanAskClass), id, text: id, status: 'review', archived: false, humanAsk: humanAskClass ? `Do I go on with ${id} now?` : undefined, humanAskClass, reviewAt: new Date(NOW - DAY).toISOString(), assignedTopicId: `chat-${id}`, ...extra,
});
const openQ = (id: string, topicId: string, question: string): BellOpenQuestion => ({
  question: { id, topicId, question, options: [], createdAt: new Date(NOW - HOUR).toISOString() }, chatName: topicId, sessionKey: topicId,
});

describe('HUBBR-06: the rule of the bell', () => {
  test('a card in review counts when it waits on the person and asks something that is theirs, in the order of the classes; the rest is listed under «Other»', () => {
    const l = layout({ cards: [
      card('m', 'money'), card('pe', 'people'), card('pu', 'public'), card('i', 'irreversible'), card('v', 'visual'),
      card('d', 'decision'), card('t', 'technical'), card('s', 'system'), card('none', undefined),
      // A question with no class is the person's too, as on the Board.
      card('bare', undefined, { humanAsk: 'Do I go on with it now?', reviewPlace: placeFor('decision') }),
      // No question at all: it waits for a yes that whoever runs the board can give.
      card('left', undefined, { reviewPlace: placeFor('decision') }),
      card('gone', 'money', { archived: true }), card('todo', 'money', { status: 'todo' }),
    ] });
    expect(keys(l.top)).toEqual(['card:m', 'card:pe', 'card:pu', 'card:i', 'card:v']);
    expect(l.groups.map((g) => [g.key, keys(g.entries)])).toEqual([['decisions', ['card:d', 'card:bare']]]);
    expect(l.total).toBe(7);
    expect(l.other.map((g) => [g.key, keys(g.entries)])).toEqual([['sorted', ['card:left']], ['cards', ['card:t', 'card:s', 'card:none']]]);
  });

  test('five on top: a deadline within 48 hours, then a stopped turn, money, a chat question, the hub; the rest in groups that add up', () => {
    const l = layout({
      model: { waiting: [topicsItem('topic:perm', NOW)], finished: [] },
      cards: [card('money', 'money'), card('v1', 'visual'), card('v2', 'visual')],
      openQuestions: [openQ('q', 'c1', 'Which one?')],
      hub: { ...NO_HUB, waiting: [hubItem('later', NOW - HOUR, NOW + 5 * DAY), hubItem('soon', NOW - HOUR, NOW + HOUR)] },
    });
    expect(keys(l.top)).toEqual(['hub:soon', 'topic:perm', 'card:money', 'open-question:q', 'card:v1']);
    expect(l.groups.map((g) => [g.key, keys(g.entries)])).toEqual([['visual', ['card:v2']], ['decisions', ['hub:later']]]);
    expect(l.total).toBe(l.top.length + bellSum(l.groups));
  });

  test('a stopped turn stays on top among two hundred rows', () => {
    const cards = Array.from({ length: 200 }, (_, n) => card(`c${n}`, 'money'));
    const l = layout({ cards, model: { waiting: [topicsItem('topic:perm', NOW)], finished: [] } });
    expect(l.top[0]!.key).toBe('topic:perm');
    expect(l.total).toBe(201);
    expect(l.top.length + bellSum(l.groups)).toBe(201);
    expect(new Set(keys(all(l))).size).toBe(201);
  });

  test('a card that asks while it works is one row, its first question, answered from the bell; the next ones come after it', () => {
    const asks = (id: string, question: string) => ({ id, topicId: 'chat-a', taskId: 'a', question, class: 'visual' as const, options: [], createdAt: '2026-12-29T10:00:00Z' });
    const two = [asks('q1', 'Do you want it warm or cool?'), asks('q2', 'Which size?')];
    const working = { ...card('a', undefined), projectId: 'p', text: 'The palette', status: 'in_progress', waitOnPerson: { reason: 'question' as const, detail: 'Do you want it warm or cool?' }, reviewPlace: undefined, openQuestions: two };
    // The attention row of the card says the same question again: it is not one more thing.
    const row: InboxItem = { ...topicsItem('task:a', NOW), kind: 'card', id: 'a', detail: 'Do you want it warm or cool?' };
    const bell = (one: typeof working, waiting: InboxItem[] = [row]) => layout({ cards: [one], openQuestions: questionsOfCards([one as never]), model: { waiting, finished: [] } });
    expect(keys(all(bell(working)))).toEqual(['card:a']);
    expect(bell(working).top[0]).toMatchObject({ question: { id: 'q1' }, card: { id: 'a', projectId: 'p' }, chatName: 'The palette' });
    const delivered = { ...working, status: 'review', reviewPlace: { section: 'you' as const, lands: false, reason: { key: 'board.review.ask.question', vars: { question: 'Do you want it warm or cool?' } } } };
    expect(bell(delivered as never, []).total).toBe(1);
    // Stopped on another question meanwhile: still the same card.
    expect(bell(working, [{ ...row, detail: 'Delete it?' }]).total).toBe(1);
    // The chat's own list has the card's questions too, and leaves them to the card.
    expect(questionsOfLiveChats(two, { 'chat-a': { name: 'A', sessionKey: 'topic:chat-a' } as never })).toEqual([]);
  });

  test('a card, the question of its chat and the note about it are one row; another chat is another', () => {
    const asked = card('a', 'money');
    expect(layout({ cards: [asked], openQuestions: [openQ('q', 'chat-a', 'Ask A?')] }).total).toBe(1);
    expect(layout({ cards: [asked], openQuestions: [openQ('q', 'chat-a', 'Something else?')] }).total).toBe(1);
    expect(layout({ cards: [asked], openQuestions: [openQ('q', 'another', 'Which size?')] }).total).toBe(2);
    // Its agent stopped on a permission too: the card is there already. A card in work has only that row.
    const stopped: InboxItem = { ...topicsItem('task:a', NOW), kind: 'card', id: 'a', reason: 'permission' };
    expect(keys(all(layout({ cards: [asked], model: { waiting: [stopped], finished: [] } })))).toEqual(['card:a']);
    const working = card('a', undefined, { status: 'in_progress', reviewPlace: undefined });
    expect(keys(all(layout({ cards: [working], model: { waiting: [stopped], finished: [] } })))).toEqual(['task:a']);
    // A hub item that names the card.
    expect(layout({ cards: [asked], hub: { ...NO_HUB, waiting: [{ ...hubItem('h', NOW), taskId: 'a' }] } }).total).toBe(1);
  });

  test('a hub item older than seven days asks «still valid?» instead of counting, unless its deadline is ahead', () => {
    const old = NOW - 8 * DAY;
    const l = layout({ hub: { ...NO_HUB, waiting: [hubItem('old', old), hubItem('overdue', old, NOW - DAY), hubItem('ahead', old, NOW + 9 * DAY), hubItem('new', NOW - DAY)] } });
    expect(keys(all(l))).toEqual(['hub:ahead', 'hub:new']);
    expect(keys(l.other.find((g) => g.key === 'stale')!.entries)).toEqual(['hub:old', 'hub:overdue']);
  });

  test('finished chats are neither rows nor number, and every one is handed to History', () => {
    const finished = Array.from({ length: 300 }, (_, n) => topicsItem(`topic:f${n}`, NOW - n, n % 2 ? 'done' : 'error'));
    const l = layout({ model: { waiting: [], finished } });
    expect(l.total).toBe(0);
    expect(all(l)).toEqual([]);
    expect(l.other).toEqual([]);
    expect(l.finished).toEqual(finished);
    expect(bellTone(l)).toBe('quiet');
  });

  test('a stopped service, the quotas, the warnings and the system ask nothing: «Other», never the number; an automation that failed is in sight and counts', () => {
    const l = layout({
      hub: { ...NO_HUB, ...liveBellHub(LIVE), waiting: [], failed: [{ key: 'gh:docs', title: 'Docs', at: NOW, reason: 'x', times: 1, atLeast: false, jobId: null }], contradictions: [{ id: 'c0', why: 'w' }] },
      health: [{ id: 'tool-down:docs', type: 'tool-down', severity: 'error', sentence: 's', destination: { section: 'tools' } }],
    });
    expect(l.total).toBe(1);
    expect(keys(l.failed)).toEqual(['job:gh:docs']);
    expect(l.other.map((g) => g.key)).toEqual(['broken', 'look', 'quota', 'system']);
  });

  test('a workflow at a gate is a stopped turn; another automation that needs you is under «Other»', () => {
    const automations = automationWaitsOf({ needsYou: [{ key: 'wf:a', title: 'A', provider: 'lobster' }, { key: 'job:b', title: 'B' }] });
    const l = layout({ hub: { ...NO_HUB, automations } });
    expect(keys(l.top)).toEqual(['automation:wf:a']);
    expect(keys(l.other.find((g) => g.key === 'automations')!.entries)).toEqual(['automation:job:b']);
  });

  test('an expired login counts, after the stopped turns; a refresh the proxy retries by itself does not', () => {
    const event = (account: string, type: string, raw: object = {}) => ({ key: `token:${account}`, kind: 'token' as const, account, profile: account, to: null, at: NOW, count: 1, type, latest: raw as Record<string, unknown> });
    const accounts = [event('a', 'auth-expired'), event('b', 'refresh-failed', { retriable: true }), event('c', 'refresh-failed', { retriable: false })];
    const l = layout({ model: { waiting: [topicsItem('topic:perm', NOW)], finished: [] }, cards: [card('m', 'money')], hub: { ...NO_HUB, accounts } });
    expect(keys(l.top)).toEqual(['topic:perm', 'account:token:a', 'account:token:c', 'card:m']);
    expect(l.total).toBe(4);
    expect(keys(l.other.find((g) => g.key === 'quota')!.entries)).toEqual(['account:token:b']);
  });

  test('a parked card is not a number, and is still listed under «Other»', () => {
    const parked: InboxItem = { ...topicsItem('task:p', NOW), kind: 'card', id: 'p', reason: 'parked' };
    const l = layout({ model: { waiting: [parked], finished: [] } });
    expect(l.total).toBe(0);
    expect(l.other.map((g) => [g.key, keys(g.entries)])).toEqual([['broken', ['task:p']]]);
  });

  test('with the list of /api/needs-you the number is that list, on top and in its group', () => {
    const needsYou = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ key: `task:${n}`, source: 'card' as const, title: `t${n}`, reason: 'review' as const, class: null, due: null, since: NOW - n, link: null, taskId: `${n}` }));
    const l = layout({ needsYou, model: { waiting: [topicsItem('topic:q', NOW)], finished: [] }, cards: [card('m', 'money')] });
    expect(l.total).toBe(7);
    expect(l.top.length + bellSum(l.groups)).toBe(7);
  });

  test('the time of a row reads like the mockup: adesso, 4 min, the clock, ieri, the date', () => {
    const tr = (key: string, vars?: Record<string, string | number>) => (key === 'bell.time.min' ? `${vars?.n} min` : key === 'bell.time.now' ? 'adesso' : 'ieri');
    const now = new Date(2026, 10, 5, 22, 0).getTime();
    expect(bellTimeLabel(now - 20_000, now, tr)).toBe('adesso');
    expect(bellTimeLabel(now - 4 * 60_000, now, tr)).toBe('4 min');
    expect(bellTimeLabel(new Date(2026, 10, 5, 20, 26).getTime(), now, tr, 'it-IT')).toBe('20:26');
    expect(bellTimeLabel(new Date(2026, 10, 4, 9, 0).getTime(), now, tr)).toBe('ieri');
    expect(bellTimeLabel(new Date(2026, 10, 1, 9, 0).getTime(), now, tr, 'it-IT')).toBe('1 nov');
  });

  test('account events: switches, limits and expired tokens of the last day, one row per kind and account', () => {
    const activity = { log: [
      { type: 'all-exhausted', ts: NOW - 10 * 60_000 },
      { type: 'rate-limited', ts: NOW - 20 * 60_000, account: 'prof-a' },
      { type: 'rate-limited', ts: NOW - 40 * 60_000, account: 'prof-a' },
      { type: 'auto-switch', ts: NOW - 30 * 60_000, from: 'prof-a', to: 'prof-b' },
      { type: 'refresh-failed', ts: NOW - 2 * HOUR, account: 'prof-b' },
      { type: 'token-refreshed', ts: NOW - HOUR, account: 'prof-b' },
      { type: 'auth-expired', ts: NOW - 3 * HOUR, account: 'prof-c' },
      { type: 'upstream-retry', ts: NOW - 5 * 60_000, account: 'prof-a' },
      { type: 'rate-limited', ts: NOW - 30 * HOUR, account: 'prof-c' },
    ] };
    const profiles = { profiles: [{ name: 'prof-a', label: 'work' }, { name: 'prof-b', label: 'spare' }, { name: 'prof-c', label: 'spare-2' }] };
    expect(accountEvents(activity, profiles, NOW).map((e) => [e.kind, e.account, e.to, e.count])).toEqual([
      ['limit', null, null, 1],
      ['limit', 'work', null, 2],
      ['switched', 'work', 'spare', 1],
      ['token', 'spare-2', null, 1],
    ]);
    // «Renew» sends the proxy's own name for the account, never its label.
    expect(accountEvents(activity, profiles, NOW).find((e) => e.kind === 'token')?.profile).toBe('prof-c');
    expect(accountEvents(null, null, NOW)).toEqual([]);
  });

  test('account rows keep what the hub said of the latest occurrence: how and why it switched, the minutes, the names, the error', () => {
    const profiles = { profiles: [{ name: 'prof-a', label: 'work' }, { name: 'prof-b', label: 'spare' }] };
    const activity = { log: [
      { type: 'proactive-switch', ts: NOW - 50 * 60_000, from: 'prof-b', to: 'prof-a' },
      { type: 'auto-switch', ts: NOW - 10 * 60_000, from: 'prof-a', to: 'prof-b', reason: '429-error' },
      { type: 'rate-limited', ts: NOW - 20 * 60_000, account: 'prof-a', retryAfter: 290 },
      { type: 'cap-exhausted', ts: NOW - 30 * 60_000, capped: ['prof-a', 'prof-b'] },
      { type: 'all-exhausted', ts: NOW - 40 * 60_000 },
      { type: 'refresh-failed', ts: NOW - 60 * 60_000, account: 'prof-b', error: 'invalid_grant' },
    ] };
    const rows = accountEvents(activity, profiles, NOW);
    const notes = (type: string) => {
      const row = rows.find((r) => r.type === type)!;
      return accountNotes(row.latest, profiles);
    };
    expect(notes('auto-switch')).toEqual([{ key: 'proxy.note.auto' }, { key: 'proxy.event.reason', vars: { code: '429' } }]);
    expect(rows.find((r) => r.kind === 'switched')).toMatchObject({ count: 2, account: 'work', to: 'spare' });
    expect(notes('rate-limited')).toEqual([{ key: 'proxy.event.minutes', vars: { n: 5 } }]);
    expect(notes('cap-exhausted')).toEqual([{ text: 'work, spare' }]);
    expect(notes('refresh-failed')).toEqual([{ text: 'invalid_grant' }]);
    // A cap on every account and every account exhausted are two rows, not one.
    expect(rows.filter((r) => r.kind === 'limit' && r.account === null).map((r) => r.type).sort()).toEqual(['all-exhausted', 'cap-exhausted']);
  });

  test('a token event written with the account e-mail still renews the account file name', () => {
    const profiles = { profiles: [{ name: 'auto-3', label: 'user@example.com' }] };
    const failed = { log: [{ type: 'refresh-failed', ts: NOW - HOUR, account: 'user@example.com' }] };
    const [row] = accountEvents(failed, profiles, NOW);
    expect(row).toMatchObject({ kind: 'token', account: 'user@example.com', profile: 'auto-3' });
    // A later refresh written with the file name clears the failure written with the e-mail.
    const healed = { log: [...failed.log, { type: 'token-refreshed', ts: NOW - 60_000, account: 'auto-3' }] };
    expect(accountEvents(healed, profiles, NOW)).toEqual([]);
  });

  test('contradictions keep the sentence only, never the files', () => {
    const data = { contradictions: { at: 1, items: [{ a: { file: '~/AGENTS.md', text: 'x' }, b: { file: '~/CLAUDE.md', text: 'y' }, why: 'comments in two languages' }, { why: '' }] } };
    expect(contradictions(data)).toEqual([{ id: 'contradiction-0', why: 'comments in two languages' }]);
  });
});

describe('HUBBR-07: the diary in History', () => {
  test('failed runs, agents, workflows and what you said; never a routine run that went well or was skipped', () => {
    const data = { items: [
      { at: NOW - 1, kind: 'auto', who: 'Mac', title: 'Backup', outcome: 'ok', what: '', link: '#automations/launchd%3Abackup' },
      { at: NOW - 2, kind: 'auto', who: 'Jarvis', title: 'Brief', outcome: 'skipped', what: '', link: '#automations/cron%3Abrief' },
      { at: NOW - 3, kind: 'auto', who: 'Jarvis', title: 'Docs reindex', outcome: 'error', what: 'exit 1' },
      { at: NOW - 4, kind: 'app', who: 'Mac', title: 'Delivery', outcome: 'undelivered', what: '' },
      { at: NOW - 5, kind: 'agente', who: 'Agente · Muse', title: 'Fixed the reindex', outcome: 'ok', what: '' },
      { at: NOW - 6, kind: 'workflow', who: 'Workflow', title: 'Dependency audit', outcome: 'ok', what: '' },
      { at: NOW - 7, kind: 'tu', who: 'Tu', title: 'You said «fine»', outcome: null, what: '' },
      { at: NOW - 8, kind: 'boh', title: 'unknown kind' },
      { kind: 'auto', title: 'no time', outcome: 'error' },
    ] };
    expect(diaryForHistory(data).map((d) => d.title)).toEqual(['Docs reindex', 'Delivery', 'Fixed the reindex', 'Dependency audit', 'You said «fine»']);
    expect(diaryForHistory(null)).toEqual([]);
  });

  test('lines of other writers stay, even with outcome ok; their noise and routine runs go', () => {
    const data = { items: [
      { at: NOW - 1, kind: 'auto', who: 'Freno del Mac', title: 'Mac bloccato 10:54–11:07 da Helium', outcome: 'ok' },
      { at: NOW - 2, kind: 'auto', who: 'Abbonamenti', title: 'claude è esaurito in anticipo', outcome: null },
      { at: NOW - 3, kind: 'auto', who: 'Coda delega', title: '⏳ In attesa: 3 lavori', outcome: 'ok' },
      { at: NOW - 4, kind: 'auto', who: 'Task Topics ↔ Promemoria', title: 'Nessuna novità', outcome: 'skipped' },
      { at: NOW - 5, kind: 'auto', who: 'Mac', title: 'Backup', outcome: 'error', what: 'exit 1', link: '#automations/launchd%3Abackup' },
    ] };
    const rows = diaryForHistory(data);
    expect(rows.map((d) => d.who)).toEqual(['Freno del Mac', 'Abbonamenti', 'Mac']);
    // A failed run keeps the automation it opens.
    expect(rows[2]!.automationKey).toBe('launchd:backup');
    expect(rows[0]!.automationKey).toBeNull();
  });
});

describe('AUTO-05: a failed round of an automation is in sight', () => {
  test('it has a row outside «Other», in the number, and is not marked seen with the finished ones', () => {
    // The row the server sends for a round that failed (`turnEnded` with an error).
    const row = { subject: 'job:j1', state: 'finished', reason: null, outcome: 'error', detail: 'Sites down', since: new Date(NOW - HOUR).toISOString(), epoch: 1, seenEpoch: 0, lit: true, unread: 0, turnUnseen: true, lastTurnAt: new Date(NOW - HOUR).toISOString(), background: [] } as const;
    const [failed] = inboxModel(new Map([['job:j1', row as never]]), {}, [], []).finished;
    const l = layout({ model: { waiting: [], finished: [failed!] } });
    expect(l.total).toBe(1);
    expect(keys(l.failed)).toEqual(['job:j1']);
    expect([l.top, l.groups, l.other]).toEqual([[], [], []]);
    expect(numberWords(l, (key, vars) => `${key} ${vars?.n ?? ''}`.trim())).toBe('inbox.number.failedOne');
    expect(l.finished).toEqual([]);
    expect(markAllSeenItems({ waiting: [], finished: [failed], working: [] })).toEqual([]);
    // With the needs-you list on the Dock it is listed in the same place.
    expect(keys(layout({ model: { waiting: [], finished: [failed!] }, needsYou: [] }).failed)).toEqual(['job:j1']);
  });
});

describe('LEAK-06: the bell does not search what counts once per card', () => {
  test('a board full of review cards reads each card a fixed number of times', () => {
    let reads = 0;
    // The answer of a card's own id, counted: a search of the counted rows per card read it once per row.
    const cards = Array.from({ length: 400 }, (_, i) => {
      const plain = card(`c${i}`, 'visual');
      return Object.defineProperty({ ...plain }, 'id', { enumerable: true, get: () => { reads += 1; return plain.id; } });
    });
    const layout = bellLayout({ model: { waiting: [], finished: [] }, hub: NO_HUB, cards, now: NOW });
    expect(layout.total).toBe(400);
    expect(layout.other.some((g) => g.key === 'cards')).toBe(false);
    expect(reads).toBeLessThan(400 * 10);
  });
});
