/**
 * ONE FACT, ONE NUMBER: for the cards the Board's tile, «Per te» and the bell say the same, and so does the phone's
 * badge, whose half of the judgement answers these same examples (`native/server-tasks/src/pure/person_wait.rs`).
 * @covers HUBBR-06, HOLD-31, ATTN-16
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import table from '../../../shared/person-wait.cases.json';
import { sortForYou } from '../components/Board/forYou/forYouModel';
import { NO_HUB, bellLayout, type BellCard } from './bellGroups';
import type { BoardTask } from './board';
import { cardStanding, cardsStanding } from './boardTabCounts';
import { whyNotPerson } from './personWait';

const NOW = Date.parse(table.now);
const cardNamed = (name: string): BoardTask => {
  const found = table.cases.find((c) => c.name === name);
  if (!found) throw new Error(`no case is called «${name}»`);
  return found.card as unknown as BoardTask;
};
const CARDS = table.cases.map((c) => c.card as unknown as BoardTask);

/** The three numbers of the client on the same cards. */
function counted(cards: readonly BoardTask[]) {
  const byStatus = { backlog: [], todo: [], in_progress: [], review: [], done: [] } as Record<BoardTask['status'], BoardTask[]>;
  for (const card of cards) byStatus[card.status].push(card);
  const { groups } = sortForYou(byStatus, NOW);
  const bell = bellLayout({ model: { waiting: [], finished: [] }, hub: NO_HUB, cards: cards as unknown as BellCard[], now: NOW });
  return { board: cardsStanding(cards).waiting, forYou: groups.look.length + groups.decide.length + groups.do.length, bell: bell.total };
}
const all = (n: number) => ({ board: n, forYou: n, bell: n });

describe('whose is a card that waits', () => {
  // The Board ages a question by the clock: it is read at the time of the examples.
  beforeAll(() => { setSystemTime(new Date(NOW)); });
  afterAll(() => { setSystemTime(); });

  test.each(table.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    const card = c.card as unknown as BoardTask;
    expect(whyNotPerson(card, NOW)).toBe(c.why as ReturnType<typeof whyNotPerson>);
    expect(cardStanding(card) === 'needsYou').toBe(c.yours);
  });

  test('the Board, «Per te» and the bell count the same cards', () => {
    expect(counted(CARDS)).toEqual(all(table.count));
  });

  test('one more question with no class raises them all', () => {
    const more = { ...cardNamed('a question with no class'), id: 'more', text: 'more', humanAsk: 'Which of the two photos do you want?' };
    expect(counted([...CARDS, more])).toEqual(all(table.count + 1));
  });

  test('a note of a wait with no «?» and a bare merge order move none of them', () => {
    const more = ['a wait for somebody, with no question in its note', 'a bare merge order'].map((name) => ({ ...cardNamed(name), id: `more ${name}` }));
    expect(counted([...CARDS, ...more])).toEqual(all(table.count));
  });
});
