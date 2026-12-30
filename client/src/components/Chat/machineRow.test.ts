/**
 * @covers TOPIC-PREVIEW-01
 */
import { describe, it, expect } from 'bun:test';
import { hookNudgeOf, isMachineRow, lastConversationMessage, machineStopOf } from './machineRow';

describe('isMachineRow', () => {
  it('the goal loop and the board envelope are machinery', () => {
    expect(isMachineRow([{ kind: 'goal-nudge', attempt: 1 }])).toBe(true);
    expect(isMachineRow([{ kind: 'goal-stop', reason: 'stalled' }])).toBe(true);
    expect(isMachineRow([{ kind: 'dispatched-envelope' }])).toBe(true);
    // The turn a user's turn-end hook asked for (HOOKS-04).
    expect(isMachineRow([{ kind: 'hook-nudge', attempt: 1 }])).toBe(true);
    // The line under a turn the machine stopped: without it the live frame's
    // sentence became the chat's preview in the sidebar.
    expect(isMachineRow([{ kind: 'machine-stop', cause: 'superseded', text: 'Fermato' }])).toBe(true);
    // One occurrence's turn of a scheduled job (R16): the chat's words, not a person's.
    expect(isMachineRow([{ kind: 'scheduled-job', jobId: 'j1', runId: 'r1' }])).toBe(true);
  });

  it('a person or a model answer is not', () => {
    expect(isMachineRow([{ kind: 'text', text: 'ciao' }])).toBe(false);
    expect(isMachineRow([])).toBe(false);
    expect(isMachineRow(undefined)).toBe(false);
  });
});

describe('machineStopOf', () => {
  it('reads the cause of the stop line, and nothing else', () => {
    expect(machineStopOf([{ kind: 'machine-stop', cause: 'wall-clock', text: 'Fermato' }])).toBe('wall-clock');
    expect(machineStopOf([{ kind: 'goal-stop', reason: 'capped' }])).toBeNull();
    expect(machineStopOf([{ kind: 'error', text: 'Nessuna risposta', cause: 'stall' }])).toBeNull();
    expect(machineStopOf(undefined)).toBeNull();
  });
});

describe('hookNudgeOf (HOOKS-04)', () => {
  it('draws the hook line from the mark and the first non-empty line of the text', () => {
    expect(hookNudgeOf([{ kind: 'hook-nudge', attempt: 2 }], '\n  Run the retrospective  \nthen apply it')).toEqual({ attempt: 2, firstLine: 'Run the retrospective' });
    expect(hookNudgeOf([{ kind: 'hook-nudge', attempt: 1 }], '')).toEqual({ attempt: 1, firstLine: '' });
  });

  it('is null on a row without the mark, even with the same words', () => {
    expect(hookNudgeOf([{ kind: 'goal-nudge', attempt: 1 }], 'Run the retrospective')).toBeNull();
    expect(hookNudgeOf(undefined, 'Run the retrospective')).toBeNull();
  });
});

// @covers CHAT-QUEUE-11
describe('lastConversationMessage', () => {
  it('a message steered into a turn does not leave the chat unanswered', () => {
    const answer = { id: 'a', blocks: null };
    expect(lastConversationMessage([answer, { id: 'u', blocks: [{ kind: 'steered' as const, into: 'a' }] }])).toEqual(answer);
  });
});
