/**
 * Hand the waits over, then archive: no order of failures may archive a chat
 * whose waits did not move, or leave them with the other chat in silence.
 *
 * @covers CHAT-CLOSE-02
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { closeWithHandoff, type CloseWithHandoffDeps } from './closeWithHandoff';

let logged: ReturnType<typeof spyOn>;
beforeEach(() => { logged = spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => logged.mockRestore());

/** The three calls, recorded in order; each answer can be replaced. */
function bench(over: Partial<CloseWithHandoffDeps> = {}) {
  const calls: string[] = [];
  const answers: CloseWithHandoffDeps = {
    handoff: async () => ({ handoffId: 'h1' }),
    undoHandoff: async () => ({ restored: 1, missed: 0 }),
    archive: async () => true,
    ...over,
  };
  const deps: CloseWithHandoffDeps = {
    handoff: (id, to) => { calls.push(`handoff ${id}>${to}`); return answers.handoff(id, to); },
    undoHandoff: (id, h) => { calls.push(`undo ${id}/${h}`); return answers.undoHandoff(id, h); },
    archive: (id, on) => { calls.push(`${on ? 'archive' : 'reopen'} ${id}`); return answers.archive(id, on); },
  };
  return { calls, deps };
}

const refused = async () => { throw new Error('refused'); };

describe('close with a hand-off', () => {
  test('hands over, then archives; undo reopens the chat and takes the waits back', async () => {
    const { calls, deps } = bench();
    const outcome = await closeWithHandoff('a', 'b', deps);
    expect(outcome.kind).toBe('closed');
    expect(calls).toEqual(['handoff a>b', 'archive a']);
    expect(outcome.kind === 'closed' && await outcome.undo()).toBe('undone');
    expect(calls.slice(2)).toEqual(['reopen a', 'undo a/h1']);
  });

  test('a refused hand-off never archives', async () => {
    const { calls, deps } = bench({ handoff: refused });
    expect(await closeWithHandoff('a', 'b', deps)).toEqual({ kind: 'handoff-failed' });
    expect(calls).toEqual(['handoff a>b']);
  });

  test('a failed archive takes the waits back', async () => {
    const { calls, deps } = bench({ archive: async () => false });
    expect(await closeWithHandoff('a', 'b', deps)).toEqual({ kind: 'archive-failed', handoffLeft: false });
    expect(calls).toEqual(['handoff a>b', 'archive a', 'undo a/h1']);
  });

  test('a failed archive whose waits do not come back says so', async () => {
    for (const undoHandoff of [refused, async () => ({ restored: 0, missed: 1 })]) {
      const { deps } = bench({ archive: async () => false, undoHandoff });
      expect(await closeWithHandoff('a', 'b', deps)).toEqual({ kind: 'archive-failed', handoffLeft: true });
    }
  });

  test('an undo that brings back only part of the waits, or none, says so', async () => {
    for (const undoHandoff of [refused, async () => ({ restored: 1, missed: 1 })]) {
      const { deps } = bench({ undoHandoff });
      const outcome = await closeWithHandoff('a', 'b', deps);
      expect(outcome.kind === 'closed' && await outcome.undo()).toBe('handoff-left');
    }
  });

  test('an undo that cannot reopen the chat leaves the waits where somebody follows them', async () => {
    const { calls, deps } = bench({ archive: async (_id, on) => on });
    const outcome = await closeWithHandoff('a', 'b', deps);
    expect(outcome.kind === 'closed' && await outcome.undo()).toBe('reopen-failed');
    expect(calls).not.toContain('undo a/h1');
  });
});
