/** @covers KANBAN-108, HUBBR-06 */
import { describe, expect, test } from 'bun:test';
import type { BoardTask } from '../../../lib/board';
import { newestFirst, nextCard, placeOf, sortForYou } from './forYouModel';

const NOW = Date.parse('2026-12-31T12:00:00Z');
const card = (over: Partial<BoardTask>): BoardTask => ({
  id: 'a', text: 'A card', status: 'review', updatedAt: '2026-12-31T10:00:00Z', reviewAt: '2026-12-31T10:00:00Z', ...over,
} as BoardTask);
const asks = (cls: string | null, over: Partial<BoardTask> = {}) => card({ humanAsk: 'Va bene il colore nuovo?', humanAskClass: cls, ...over });

describe('where a waiting card goes', () => {
  test('a picture to judge goes under «look», the same class without one under «decide»', () => {
    expect(placeOf(asks('visual', { previewImage: '/tmp/a.png' }), NOW)).toEqual({ group: 'look' });
    expect(placeOf(asks('visual'), NOW)).toEqual({ group: 'decide' });
  });
  test('money, public, people, irreversible and decision are choices', () => {
    for (const cls of ['money', 'public', 'people', 'irreversible', 'decision']) expect(placeOf(asks(cls), NOW)).toEqual({ group: 'decide' });
  });
  test('technical and system are sorted by whoever runs the board', () => {
    for (const cls of ['technical', 'system']) expect(placeOf(asks(cls), NOW)).toEqual({ aside: 'sorted' });
  });
  test('a written question with no class is the person\'s; a delivery\'s «Decisione» line with no class is not', () => {
    expect(placeOf(asks(null), NOW)).toEqual({ group: 'decide' });
    const delivery = { content: '**Cosa e perché** Fatto.\n**Decisione** unire (consigliata).', author: 'agent:abc', kind: 'comment' };
    const line = card({ recentComments: [delivery] as unknown as BoardTask['recentComments'], delivery: { decision: 'unire (consigliata).' } } as Partial<BoardTask>);
    expect(placeOf(line, NOW)).not.toEqual({ group: 'decide' });
  });
  test('with no class, a question older than a week is old', () => {
    expect(placeOf(asks(null, { reviewAt: '2026-12-01T10:00:00Z' }), NOW)).toEqual({ aside: 'old' });
    expect(placeOf(asks(null, { reviewAt: '2026-12-26T10:00:00Z' }), NOW)).toEqual({ group: 'decide' });
  });
  test('with no class, a wait\'s note is a question only if it asks', () => {
    const wait = (detail: string) => card({ status: 'backlog', waitOnPerson: { reason: 'waits', detail } } as Partial<BoardTask>);
    expect(placeOf(wait('la revisione dice di unire, ma il server la tiene'), NOW)).toEqual({ aside: 'sorted' });
    expect(placeOf(wait('Cifro il disco o tengo i segreti cifrati?'), NOW)).toEqual({ group: 'decide' });
  });
  test('with no class, a block that offers only the server\'s merge orders is sorted; a real choice beside them is not', () => {
    const block = (...options: string[]) => card({
      recentComments: [{ author: 'agent:abc', kind: 'comment', content: `\`\`\`question\nFaccio entrare anche la seconda parte?\n${options.map((o) => `- ${o}`).join('\n')}\n\`\`\`` }],
      waitOnPerson: { reason: 'question', detail: 'Faccio entrare anche la seconda parte?' },
    } as unknown as Partial<BoardTask>);
    expect(placeOf(block('Landa su main'), NOW)).toEqual({ aside: 'sorted' });
    expect(placeOf(block('Landa su main', 'Landa e pubblica'), NOW)).toEqual({ aside: 'sorted' });
    expect(placeOf(block('Landa e pubblica'), NOW)).toEqual({ aside: 'sorted' });
    expect(placeOf(block('Landa su main', 'Aspetta, cambio il colore'), NOW)).toEqual({ group: 'decide' });
  });
  test('a decision older than a week is old', () => {
    expect(placeOf(asks('decision', { reviewAt: '2026-12-01T10:00:00Z' }), NOW)).toEqual({ aside: 'old' });
  });
  test('a delivery with no question does not reach the person', () => {
    expect(placeOf(card({ humanAskClass: 'visual' }), NOW)).toEqual({ aside: 'noQuestion' });
  });
  test('a card stopped on an error waits for somebody to unblock it; one out of launches asks the person', () => {
    const at = (code: string) => ({ section: 'you', reason: { key: `board.review.ask.${code}`, vars: {} }, lands: false } as BoardTask['reviewPlace']);
    expect(placeOf(asks('money', { reviewPlace: at('run_error') }), NOW)).toEqual({ aside: 'stopped' });
    // Nobody starts it again by itself: «go on or close» is a choice only the person takes.
    expect(placeOf(asks('decision', { reviewPlace: at('spent') }), NOW)).toEqual({ group: 'decide' });
  });
  test('a question nobody can read in a list waits apart, never dropped, until its asker says it in one sentence', () => {
    const torn = asks('decision', { humanAsk: 'The copies take 6 GB. Do I delete them tonight?' });
    const by = (task: BoardTask) => sortForYou({ backlog: [], todo: [], in_progress: [], review: [{ ...task, waitOnPerson: { reason: 'human_ask' } } as BoardTask], done: [] }, NOW);
    expect(by(torn).unclear.map((c) => c.id)).toEqual(['a']);
    expect(Object.values(by(torn).aside).flat(), 'never among what does not wait for them').toEqual([]);
    expect(by({ ...torn, unclearUntil: '2026-12-31T11:59:00Z' }).groups.decide.map((c) => c.id), 'nobody rewrote it in a day').toEqual(['a']);
    expect(by({ ...torn, humanAskClass: 'money' }).groups.decide.map((c) => c.id), 'money is never put aside').toEqual(['a']);
    expect(by({ ...torn, humanAskShort: 'Do I delete the old copies?' }).groups.decide.map((c) => c.id)).toEqual(['a']);
    // What only their hands can do has to be said too.
    expect(placeOf(card({ humanAskKind: 'hands' }), NOW)).toEqual({ aside: 'unclear' });
  });
  test('what the asker declares wins: hands are «yours to do», news asks nothing', () => {
    expect(placeOf(asks(null, { humanAskKind: 'password' }), NOW)).toEqual({ group: 'do' });
    expect(placeOf(asks('visual', { humanAskKind: 'news' }), NOW)).toEqual({ group: 'news' });
  });
  test('an alarm a sensor wrote is not the person\'s; a server that does not send who asked takes nothing away', () => {
    const alarm = asks('decision', { createdBy: 'cron:channel-reliability' });
    expect(placeOf({ ...alarm, humanAskAuthor: null }, NOW)).toEqual({ aside: 'automatic' });
    expect(placeOf(alarm, NOW)).toEqual({ group: 'decide' });
    expect(placeOf({ ...alarm, humanAskAuthor: 'agent' }, NOW)).toEqual({ group: 'decide' });
  });
  test('a card a sensor opened, whose question an agent left in the thread, stays theirs', () => {
    const asked = { author: 'agent:abc', content: '```question\nRiavvio il nodo questa notte?\n- Sì\n- No\n```', kind: 'comment' };
    const card = asks('decision', { createdBy: 'cron:mac-health', humanAskAuthor: null, recentComments: [asked] as unknown as BoardTask['recentComments'] });
    expect(placeOf(card, NOW)).toEqual({ group: 'decide' });
  });
});

describe('the order of reading', () => {
  test('newest first, and a card touched while being read keeps its place', () => {
    const stamps = new Map<string, string>();
    const since = (c: BoardTask) => c.updatedAt;
    const older = card({ id: 'old', updatedAt: '2026-12-30T10:00:00Z' });
    const newer = card({ id: 'new' });
    expect(newestFirst([older, newer], stamps, since).map((c) => c.id)).toEqual(['new', 'old']);
    const touched = { ...older, updatedAt: '2026-12-31T11:00:00Z' };
    expect(newestFirst([touched, newer], stamps, since).map((c) => c.id)).toEqual(['new', 'old']);
  });
  test('after an answer comes the next one still asking, else the one before', () => {
    const cards = ['a', 'b', 'c'].map((id) => card({ id }));
    expect(nextCard(cards, 'b', (id) => id === 'b')).toBe('c');
    expect(nextCard(cards, 'c', (id) => id === 'c')).toBe('b');
    expect(nextCard(cards, 'a', () => true)).toBeNull();
  });
});
