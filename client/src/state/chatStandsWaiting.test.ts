/** @covers LAYOUT-50, CHAT-WORK-02 */
import { describe, expect, test } from 'bun:test';
import type { CloseState, CloseWait } from '../../../shared/close-state';
import { saidOf, saidWords, type WaitFacts } from './chatSaid';
import { standsWaiting, type StandingFacts } from './chatStandsWaiting';

const rest: StandingFacts = { turnOpen: false, inProgress: false, tasks: [], agents: 0, state: undefined, sent: false };
const verdict = (...waits: Partial<CloseWait>[]) => ({ phase: 'waiting', waits: waits.map((w, i) => ({ key: `${i}`, label: '', ...w })) }) as unknown as CloseState;

describe('a chat that waits', () => {
  test('its agents, a card it sent, a pull request, an hour, a person', () => {
    for (const facts of [{ agents: 2 }, { sent: true }, { inProgress: true, tasks: [{ kind: 'subagent' }] }, { state: verdict({ kind: 'pr' }) }, { state: verdict({ kind: 'time' }) }, { state: verdict({ kind: 'person' }) }]) {
      expect(standsWaiting({ ...rest, ...facts }), JSON.stringify(facts)).toBe(true);
    }
  });
  test('a turn open, a command of its own, a question and a turn that starts are not waits', () => {
    for (const facts of [{ turnOpen: true, agents: 2 }, { inProgress: true, tasks: [{ kind: 'subagent' }, { kind: 'command' }] }, { state: verdict({ kind: 'question' }) }, { inProgress: true }, {}]) {
      expect(standsWaiting({ ...rest, ...facts }), JSON.stringify(facts)).toBe(false);
    }
  });
  test('the words are the ones of the line over the field, and the fact agrees with them', () => {
    const tr = (key: string, vars?: Record<string, unknown>) => [key, ...Object.values(vars ?? {})].join(' ');
    const none: WaitFacts = { agents: 0, atWork: 0, commands: 0, questions: 0, agentNames: [], own: [], resuming: false };
    const said = saidOf(tr as never, 'it', verdict({ kind: 'pr', prNumber: 12 }, { kind: 'card', label: 'Prezzi' }), none, []);
    expect(said?.fact).toBe('waiting');
    expect(saidWords(said!, tr as never, 'it')).toBe('chat.closeWaiting PR #12, Prezzi');
    expect(saidOf(tr as never, 'it', undefined, { ...none, commands: 1 }, [])?.fact).toBe('working');
    expect(saidOf(tr as never, 'it', verdict({ kind: 'question' }), none, [])?.fact).toBe('needs-you');
    expect(saidOf(tr as never, 'it', verdict({ kind: 'person', label: 'Laura' }), none, [])?.fact).toBe('waiting');
  });
});
