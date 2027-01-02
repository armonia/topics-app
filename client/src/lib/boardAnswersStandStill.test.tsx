/**
 * A row that asks the board one thing is woken by that answer, not by every card
 * that moves on any board.
 *
 * @covers FEEDCOST-11
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mount } from '../test/reactHarness';
import type { BoardTask } from './board';
import { __resetBoardTasks, setAnsweredCards, setBoardTasks, useBoardTasksSelect } from './boardTasksStore';

const card = (id: string, projectId: string, text = id) => ({ id, projectId, text, status: 'in_progress' }) as unknown as BoardTask;

afterEach(() => { setAnsweredCards(null); __resetBoardTasks(); });

describe('one answer of the board', () => {
  test('a card of another board moves: nobody is drawn; one of this board: once, with the new answer', () => {
    setBoardTasks([card('a', 'here'), card('b', 'there')]);
    const drawn: number[] = [];
    function Count(): null {
      drawn.push(useBoardTasksSelect((tasks) => tasks.filter((t) => t.projectId === 'here').length));
      return null;
    }
    const row = mount(<Count />);
    try {
      const before = drawn.length;
      setBoardTasks([card('a', 'here'), card('b', 'there', 'another title')]);
      setBoardTasks([card('a', 'here'), card('b', 'there'), card('c', 'there')]);
      expect(drawn.length).toBe(before);
      setBoardTasks([card('a', 'here'), card('d', 'here')]);
      expect(drawn.length).toBeGreaterThan(before);
      expect(drawn.at(-1)).toBe(2);
    } finally { row.unmount(); }
  });

  test('a card answered here leaves the number at once, and «Undo» puts it back', () => {
    setBoardTasks([card('a', 'here'), card('b', 'here')]);
    const drawn: number[] = [];
    function Asking(): null {
      drawn.push(useBoardTasksSelect((tasks) => tasks.filter((t) => !t.answeredHere).length));
      return null;
    }
    const row = mount(<Asking />);
    try {
      setAnsweredCards((t) => t.id === 'a');
      expect(drawn.at(-1)).toBe(1);
      setAnsweredCards(null);
      expect(drawn.at(-1)).toBe(2);
    } finally { row.unmount(); }
  });
});
