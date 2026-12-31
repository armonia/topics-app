/**
 * THE LIT CARDS (tasks.md 1.13, BOARD-1): the tray's menu and a closed folder of
 * the sidebar list and count the lit `task:` subjects of a board (every board
 * for the general one): a card in review, a parked card, and a card whose agent
 * asks something mid-turn. The board tab and the Board tile count the cards the
 * board draws instead (`lib/boardTabCounts.test.ts`, ATTN-16).
 *
 * @covers CHROME-COUNT-01
 */
import { describe, test, expect } from 'bun:test';
import { boardLitCards } from '../../state/attentionRollups';
import { chromeAttentionSubjects } from '../../state/attentionTotal';
import type { AttentionSnapshot } from '../../../../shared/attention';

/** How many things the lit cards of a board ask. */
const lit = (...of: Parameters<typeof boardLitCards>) => boardLitCards(...of).reduce((n, c) => n + c.attention.count, 0);

function card(id: string, over: Partial<AttentionSnapshot>): AttentionSnapshot {
  return {
    subject: `task:${id}`, state: 'idle', reason: null, outcome: null, detail: null, since: '2026-10-03T10:00:00.000Z',
    epoch: 1, seenEpoch: 0, lit: false, unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
  };
}

const rowsOf = (...rows: AttentionSnapshot[]) => new Map(rows.map((r) => [r.subject, r]));
const cards = [{ id: 'r', projectId: 'p1' }, { id: 'k', projectId: 'p1' }, { id: 'w', projectId: 'p2' }, { id: 'q', projectId: 'p1' }];

describe('lit cards: review + parked + a wait mid-turn', () => {
  test('one board in review, one parked, one asking a permission: the general board says 3, its projects their own', () => {
    const rows = rowsOf(
      card('r', { state: 'needs-you', reason: 'review', lit: true }),
      card('k', { state: 'needs-you', reason: 'parked', lit: true }),
      card('w', { state: 'needs-you', reason: 'permission', lit: true }),
      card('q', { state: 'idle' }),
    );
    expect(lit(rows, cards, null)).toBe(3);
    expect(lit(rows, cards, 'p1')).toBe(2);
    expect(lit(rows, cards, 'p2')).toBe(1);
  });

  test('the parked card put back in the queue: one is left', () => {
    const before = rowsOf(card('r', { state: 'needs-you', reason: 'review', lit: true }), card('k', { state: 'needs-you', reason: 'parked', lit: true }));
    const after = rowsOf(card('r', { state: 'needs-you', reason: 'review', lit: true }), card('k', { state: 'idle' }));
    expect([lit(before, cards, 'p1'), lit(after, cards, 'p1')]).toEqual([2, 1]);
  });

  test('the general board counts the same cards the Dock counts', () => {
    const rows = rowsOf(card('r', { state: 'needs-you', reason: 'review', lit: true }), card('w', { state: 'needs-you', reason: 'question', lit: true }));
    expect(lit(rows, cards, null)).toBe(chromeAttentionSubjects(rows, {}, []).length);
  });

  test('a card the list does not hold yet counts on the general board only', () => {
    const rows = rowsOf(card('new', { state: 'needs-you', reason: 'review', lit: true }));
    expect([lit(rows, cards, null), lit(rows, cards, 'p1')]).toEqual([1, 0]);
  });

  test('a step the feed does not hold lights its project when its row says the project (DEF-02)', () => {
    const rows = rowsOf(card('step', { state: 'needs-you', reason: 'review', lit: true, projectId: 'p2', cardTitle: 'Step' }));
    expect([lit(rows, cards, null), lit(rows, cards, 'p2'), lit(rows, cards, 'p1')]).toEqual([1, 1, 0]);
    expect(boardLitCards(rows, cards, 'p2').map((c) => [c.id, c.title, c.reason])).toEqual([['step', 'Step', 'review']]);
  });
});

