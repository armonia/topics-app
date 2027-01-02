/**
 * A FULL BELL MADE SHORT: the shapes a long-used install holds on one morning, with invented names. Eight kinds of
 * things wait at once, some of them twice, some old, some over, some written in English by the server or with a path
 * in the middle. What only the person can answer is five rows and four closed groups, and that is the number: the cards
 * that somebody else can sort are listed under «Other». Of the cards the board counts the same ones, and so does «Per te».
 * @covers HUBBR-06, ATTN-16, HOLD-31
 */
// The bell takes the person rule from the chunk it is loaded in: here it is simply in.
import './personWait';
import { describe, expect, setSystemTime, test } from 'bun:test';
import { NO_HUB, bellLayout, bellSum, cardAsk, type BellCard, type BellEntry, type BellOpenQuestion } from './bellGroups';
import { bellAutomations } from './bellAutomations';
import { boardWorkCounts } from './boardTabCounts';
import { saidThing, soundsAlike } from './bellSameThing';
import { bellText, repeatedFailure, serverNotice } from './bellText';
import { inboxModel } from './inboxModel';
import type { BoardTask } from './board';
import type { WaitingItem } from './hubSystem';
import type { AttentionSnapshot } from '../../../shared/attention';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

const row = (subject: string, over: Partial<AttentionSnapshot>): [string, AttentionSnapshot] => [subject, {
  subject, state: 'needs-you', reason: 'question', outcome: null, detail: null, since: iso(1), epoch: 1, seenEpoch: 0, lit: true,
  unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
}];
const review = (id: string, askClass: string | null, ask: string | null, over: Partial<BellCard> = {}): BellCard => ({
  id, text: `Card ${id}`, status: 'review', archived: false, projectId: 'p', humanAsk: ask ?? undefined, humanAskClass: askClass, reviewAt: iso(3), assignedTopicId: `chat-${id}`,
  reviewPlace: { section: 'you', reason: { key: ask ? 'board.review.ask.question' : 'board.review.ask.approve', vars: ask ? { question: ask } : {} }, lands: false }, ...over,
});
const note = (id: string, title: string, over: Partial<WaitingItem> = {}): WaitingItem => ({ id, kind: 'decisione', title, why: null, link: null, automationKey: null, place: null, from: null, due: null, since: NOW - 2 * DAY, ...over });
const asked = (id: string, topicId: string, question: string): BellOpenQuestion => ({ question: { id, topicId, question, options: [], createdAt: iso(1) }, chatName: `Chat ${topicId}`, sessionKey: topicId });

const CARDS: BellCard[] = [
  review('licence', 'money', 'Renew the invoices licence for the studio?'),
  review('reminder', 'people', 'Do I write to Ada about the receipt?'),
  review('post', 'public', 'Publish the new home page?'),
  // Two weeks old and still counted: what cannot be undone waits as long as it takes.
  review('wipe', 'irreversible', 'Delete the old backups in /srv/data/backup-old?', { reviewAt: iso(16) }),
  review('move', 'irreversible', 'Move the archive to the other disk?'),
  review('look-1', 'visual', 'Is the small logo right?'),
  review('look-2', 'visual', 'Are the colours of the night theme right?'),
  review('dec-1', 'decision', 'Do I merge the two branches?'),
  review('dec-old', 'decision', 'Keep the first version?', { reviewAt: iso(9) }),
  review('tech', 'technical', 'Which cache do I clear?'),
  review('done-1', null, null),
  review('done-2', null, null),
  // Outside Review, and waiting all the same: a parked question and an agent stopped halfway.
  review('later', null, null, { status: 'backlog', reviewPlace: undefined, waitOnPerson: { reason: 'waits', detail: 'Which of the two rooms?' } }),
  review('halfway', null, null, { status: 'in_progress', reviewPlace: undefined, reviewAt: null, waitOnPerson: { reason: 'question', detail: 'Question while working:\n\nDo I switch the seven jobs on?' } }),
  // Not the person's: closed, archived, in the hands of its checks, at work.
  review('closed', 'money', 'Old question?', { status: 'done' }),
  review('put-away', 'money', 'Old question?', { archived: true }),
  review('checks', null, null, { reviewPlace: { section: 'moving', at: { key: 'board.review.at.checks' }, lands: true } }),
  review('working', null, null, { status: 'in_progress', reviewPlace: undefined, dispatchState: 'working' }),
];

const ROWS = new Map([
  ...CARDS.filter((c) => c.status === 'review' && !c.archived).map((c) => row(`task:${c.id}`, { reason: 'review' })),
  // The chat of a card stopped on the card's own question, and a chat with no card.
  row('topic:chat-licence', { detail: 'Renew the invoices licence for the studio?' }),
  row('topic:alone', { detail: 'Which photo do you want in /Users/ada/pictures/holiday.png?' }),
  // Three jobs that broke weeks ago, sixteen that an agent made and nobody switched on.
  ...[1, 2, 3].map((n) => row(`job:broken-${n}`, { state: 'finished', reason: null, outcome: 'error', detail: `Night check ${n} has failed 3 times in a row`, since: iso(20) })),
  ...Array.from({ length: 16 }, (_, n) => row(`job:unsigned-${n}`, { reason: 'parked', detail: `Weekly look ${n}` })),
]);
const TOPICS = Object.fromEntries(['chat-licence', 'alone', 'pinned'].map((id) => [id, { id, name: `Chat ${id}`, archived: false, sessionKey: id }]));

const HUB = { ...NO_HUB, waiting: [
  note('same-matter', 'Invoices: problem with the licence renewal of the studio'),
  note('names-card', 'About the post', { taskId: 'post' }),
  note('over', 'About a card that was closed', { taskId: 'closed' }),
  note('twice-a', 'Send the thirty orders to the client?'),
  note('twice-b', 'Send the thirty orders to the client'),
  note('login', 'Log in again by tomorrow', { due: NOW + DAY }),
  ...Array.from({ length: 70 }, (_, n) => note(`old-${n}`, `Old matter number ${n}`, { since: NOW - 30 * DAY })),
] };

const layout = () => bellLayout({
  model: inboxModel(ROWS as never, TOPICS as never, [], CARDS), hub: HUB, cards: CARDS, now: NOW,
  openQuestions: [asked('q1', 'pinned', 'Which song goes under the video?'), asked('q2', 'chat-dec-1', 'Do I merge the two branches?')],
});
const keys = (entries: readonly BellEntry[]) => entries.map((e) => e.key);
const counted = (l: ReturnType<typeof layout>) => [...l.top, ...l.groups.flatMap((g) => g.entries)];

describe('HUBBR-06: a full bell is five rows and four closed groups', () => {
  test('the number: the cards only the person can decide, the chats and the notes that are on no card', () => {
    const l = layout();
    // The board ages a question by the clock: read it at the scene's time, or this test turns red by itself.
    setSystemTime(new Date(NOW));
    const board = boardWorkCounts(CARDS as unknown as BoardTask[], null).find((c) => c.kind === 'needsYou')!.n;
    setSystemTime();
    const ofCards = (entries: readonly BellEntry[]) => keys(entries).filter((k) => k.startsWith('card:'));
    const mine = ofCards(counted(l));
    // Two carry no class and ask all the same: the agent stopped halfway and the parked question.
    expect(mine.sort()).toEqual(['card:dec-1', 'card:halfway', 'card:later', 'card:licence', 'card:look-1', 'card:look-2', 'card:move', 'card:post', 'card:reminder', 'card:wipe']);
    // No card is lost: what the bell does not count is in «Other», in one of its two groups.
    const aside = ofCards(l.other.filter((g) => g.key === 'sorted' || g.key === 'stale').flatMap((g) => g.entries));
    expect(aside.sort()).toEqual(['card:dec-old', 'card:done-1', 'card:done-2', 'card:tech']);
    expect(board).toBe(mine.length);
    expect(keys(counted(l)).filter((k) => !k.startsWith('card:')).sort()).toEqual(['hub:login', 'hub:twice-a', 'open-question:q1', 'topic:alone']);
    // The note that only sounds like the licence card is under «Other», and in the number.
    expect(l.other.filter((g) => g.key === 'similar').flatMap((g) => keys(g.entries))).toEqual(['hub:same-matter']);
    // And the three automations that broke, which are in sight and in the number (AUTO-05).
    expect(l.total).toBe(18);
    expect(l.total).toBe(l.top.length + l.failed.length + bellSum(l.groups) + 1);
  });

  test('five on top, all things to answer, the most pressing first; a job that broke weeks ago is in sight under them', () => {
    expect(keys(layout().top)).toEqual(['hub:login', 'topic:alone', 'card:licence', 'card:reminder', 'card:post']);
    expect(keys(layout().failed).sort()).toEqual(['job:broken-1', 'job:broken-2', 'job:broken-3']);
  });

  test('four groups at most, in one order; everything else under «Other», off the number', () => {
    const l = layout();
    expect(l.groups.map((g) => [g.key, g.entries.length])).toEqual([['irreversible', 2], ['chat', 1], ['visual', 2], ['decisions', 4]]);
    expect(l.other.map((g) => [g.key, g.entries.length])).toEqual([['similar', 1], ['sorted', 3], ['stale', 71], ['cards', 1], ['automations', 16]]);
  });

  test('every card says what it asks; one with no question only waits for an approval', () => {
    expect(cardAsk(CARDS[0]!)).toBe('Renew the invoices licence for the studio?');
    expect(cardAsk(CARDS.find((c) => c.id === 'later')!)).toBe('Which of the two rooms?');
    expect(cardAsk(CARDS.find((c) => c.id === 'done-1')!)).toBeNull();
  });
});

describe('HUBBR-06: a likeness of words never makes a row disappear', () => {
  const read = (waiting: WaitingItem[], openQuestions: BellOpenQuestion[] = [], cards: BellCard[] = []) =>
    bellLayout({ model: { waiting: [], finished: [] }, hub: { ...NO_HUB, waiting }, cards, now: NOW, openQuestions });
  const all = (l: ReturnType<typeof read>) => keys([...l.top, ...l.groups.flatMap((g) => g.entries), ...l.other.flatMap((g) => g.entries)]);

  test('two bills that differ only by the supplier are two, and both can be reached', () => {
    const l = read([note('a', 'Pagare fattura Hetzner dicembre'), note('b', 'Pagare fattura Vercel dicembre')]);
    expect(l.total).toBe(2);
    expect(all(l)).toEqual(['hub:a', 'hub:b']);
    expect(l.other.map((g) => [g.key, keys(g.entries)])).toEqual([['similar', ['hub:b']]]);
  });

  test('the same thing twice stays one: the same words, or the card the note names', () => {
    const twice = read([note('a', 'Pagare fattura Hetzner dicembre'), note('b', 'Pagare fattura Hetzner, dicembre.')]);
    expect([twice.total, all(twice)]).toEqual([1, ['hub:a']]);
    const named = read([note('a', 'Pagare fattura Hetzner dicembre', { taskId: 'bill' })], [], [review('bill', 'money', 'Do I pay the December bill?')]);
    expect([named.total, all(named)]).toEqual([1, ['card:bill']]);
  });

  test('two chats that ask with the same words are two; one chat that asks twice is one', () => {
    const l = read([], [asked('q1', 'one', 'Do I go on?'), asked('q2', 'two', 'Do I go on?'), asked('q3', 'two', 'Do I go on?')]);
    expect([l.total, all(l)]).toEqual([2, ['open-question:q1', 'open-question:q2']]);
  });
});

describe('HUBBR-06: the bell says things, not places on a disk', () => {
  const tr = (key: string, vars?: Record<string, string | number>) => ({ 'bell.text.file': 'a file', 'bell.text.folder': `«${vars?.name}»` })[key] ?? `${key} ${Object.values(vars ?? {}).join(' ')}`;

  test.each([
    ['Which photo do you want in /Users/ada/pictures/holiday.png?', 'Which photo do you want in a file?'],
    ['Delete the old backups in /srv/data/backup-old?', 'Delete the old backups in «backup-old»?'],
    ['Take C:\\backup-h1 off the disk', 'Take «backup-h1» off the disk'],
    ['Open `notes.md`, then **say yes**', 'Open a file, then say yes'],
    [`Group chat: ${'1'.repeat(18)}@g.us: Ada asks for the times`, 'Group chat: Ada asks for the times'],
    ['Delete the two samples (/root/sample.sh and .txt)?', 'Delete the two samples (a file and .txt)?'],
    ['Question while working:\n\nDo I switch the seven jobs on?', 'Do I switch the seven jobs on?'],
    ['Yes and/or no, 24/7, on https://example.com/it at 3.5 GB?', 'Yes and/or no, 24/7, on https://example.com/it at 3.5 GB?'],
  ])('%s', (raw, said) => { expect(bellText(raw, tr)).toBe(said); });

  test('a sentence the server writes in English is said in the reader\'s language', () => {
    expect(repeatedFailure('Night check has failed 3 times in a row')).toEqual({ name: 'Night check', times: 3 });
    expect(repeatedFailure('Night check')).toBeNull();
    expect(serverNotice('The job "Night check" waits for you', tr)).toBe('bell.notice.jobWaits Night check ');
    expect(serverNotice('A title of somebody else', tr)).toBe('A title of somebody else');
  });

  test('two texts sound alike by the words they share, never when they name two numbers', () => {
    const same = (a: string, b: string) => soundsAlike(saidThing(a), saidThing(b));
    expect(same('Renew the invoices licence for the studio?', 'Invoices: problem with the licence renewal of the studio')).toBe(true);
    expect(same('Merge request 437 of the studio', 'Merge request 423 of the studio')).toBe(false);
    expect(same('Add Refine to the studio?', 'Add Observer to the studio?')).toBe(false);
    expect(same('Merge it?', 'Merge it?')).toBe(false);
  });
});

describe('the automations of the bell, by the one rule of the Agents page', () => {
  const runs = (outcomes: string) => [...outcomes].map((c, i) => ({ at: NOW - (i + 1) * DAY, outcome: c === 'e' ? 'error' : 'ok' }));
  const auto = (key: string, level: string, over: object = {}) => ({ key, provider: 'desktop', title: key, level, reason: null, since: NOW - 4 * DAY, last: { at: NOW - DAY, outcome: 'error' }, history: runs('eeeo'), ...over });
  const raw = { cards: {}, needsYou: [
    // Broken for long, and good again since: nothing to say, though the hub still lists it.
    auto('over', 'te', { last: { at: NOW - DAY, outcome: 'ok' }, history: runs('ooo') }),
    auto('vote', 'te', { since: null, last: { at: NOW - DAY, outcome: 'ok' }, history: runs('ooo') }),
  ], broken: [auto('night', 'rotto', { reason: 'night: it stopped' })] };

  test('one that recovered leaves by itself; a broken one says how many rounds and since when', () => {
    const { failed, automations } = bellAutomations(raw);
    expect(failed.map((f) => [f.title, f.times, f.reason, f.at])).toEqual([['night', 3, null, NOW - 4 * DAY]]);
    expect(automations.map((a) => [a.title, a.gate])).toEqual([['vote', false]]);
  });

  test('a job the hub and Topics both list as broken is one row', () => {
    const { failed } = bellAutomations(raw);
    const hub = { ...NO_HUB, failed: failed.map((f) => ({ ...f, jobId: 'broken-1' })) };
    const model = inboxModel(ROWS as never, TOPICS as never, [], CARDS);
    expect(keys(bellLayout({ model, hub, cards: [], now: NOW }).failed)).toEqual(['job:night', 'job:broken-2', 'job:broken-3']);
  });
});
