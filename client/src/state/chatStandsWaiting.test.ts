/** @covers LAYOUT-51, CHAT-WORK-02, CHAT-CLOSE-02 */
import { describe, expect, test } from 'bun:test';
import type { CloseState, CloseWait } from '../../../shared/close-state';
import { saidOf, saidWords, type WaitFacts } from './chatSaid';
import type { BoardTask } from '../lib/board';
import { askOfOwner } from '../../../shared/ask-of-owner';
import { standsWaiting, waitsForCard, type StandingFacts } from './chatStandsWaiting';

const rest: StandingFacts = { turnOpen: false, inProgress: false, tasks: [], agents: 0, state: undefined, sent: false };
const verdict = (...waits: Partial<CloseWait>[]) => ({ phase: 'waiting', waits: waits.map((w, i) => ({ key: `${i}`, label: '', ...w })) }) as unknown as CloseState;

describe('a chat that waits', () => {
  test('its agents, a card it sent, a pull request, an hour, a person', () => {
    for (const facts of [{ agents: 2 }, { sent: true }, { inProgress: true, tasks: [{ kind: 'subagent' }] }, { state: verdict({ kind: 'pr' }) }, { state: verdict({ kind: 'time' }) }, { state: verdict({ kind: 'person' }) }]) {
      expect(standsWaiting({ ...rest, ...facts }), JSON.stringify(facts)).toBe(true);
    }
  });
  test('a turn open, a command of its own, a question and a turn that starts are not waits', () => {
    for (const facts of [{ turnOpen: true, agents: 2 }, { inProgress: true, tasks: [{ kind: 'subagent' }, { kind: 'command' }] }, { state: verdict({ kind: 'question' }) }, { inProgress: true }, { state: verdict({ kind: 'person' }), asksOwner: true }, {}]) {
      expect(standsWaiting({ ...rest, ...facts }), JSON.stringify(facts)).toBe(false);
    }
  });
  test('the words are the ones of the line over the field, and the fact agrees with them', () => {
    const tr = (key: string, vars?: Record<string, unknown>) => [key, ...Object.values(vars ?? {})].join(' ');
    const none: WaitFacts = { agents: 0, atWork: 0, commands: 0, questions: 0, agentNames: [], own: [], resuming: false };
    const said = saidOf(tr as never, 'it', verdict({ kind: 'pr', prNumber: 12 }, { kind: 'card', label: 'Prezzi' }), null, none, []);
    expect(said?.fact).toBe('waiting');
    expect(saidWords(said!, tr as never, 'it')).toBe('chat.closeWaiting PR #12, Prezzi');
    expect(saidOf(tr as never, 'it', undefined, null, { ...none, commands: 1 }, [])?.fact).toBe('working');
    expect(saidOf(tr as never, 'it', verdict({ kind: 'question' }), null, none, [])?.fact).toBe('needs-you');
    // The person of the app by name is asked; a colleague or another chat is waited for.
    // Finished and kept by a card it left to the board: the row names the card (CHAT-CLOSE-02).
    const card = { key: 'card:1', kind: 'card' as const, label: 'Prezzi' };
    const kept = saidOf(tr as never, 'it', { phase: 'closable', waits: [], handoff: null, keptBy: [card] }, null, none, []);
    expect([kept?.kind, kept?.text, kept?.links]).toEqual(['finished', 'chat.standing.finishedKept', [card]]);
    const person = (label: string) => saidOf(tr as never, 'it', verdict({ kind: 'person', label }), 'Attilio Cianci', none, []);
    expect([person('Attilio: sì alla mail')?.fact, person('Attilio: sì alla mail')?.text]).toEqual(['needs-you', 'chat.standing.asksYou sì alla mail']);
    expect([person('Laura: il girato')?.fact, person('chat madre: il via, dopo Attilio')?.fact, person('Attilione: x')?.fact]).toEqual(['waiting', 'waiting', 'waiting']);
  });
  test('a wait on a file is told by what the agent waits for, never by the name of the file', () => {
    const tr = (key: string, vars?: Record<string, unknown>) => [key, ...Object.values(vars ?? {})].join(' ');
    const none: WaitFacts = { agents: 0, atWork: 0, commands: 0, questions: 0, agentNames: [], own: [], resuming: false };
    const file = [{ key: 'ready.txt', kind: 'local', label: 'ready.txt', count: 1 }];
    const words = (state: CloseState | undefined, own: WaitFacts['own'] = []) => saidWords(saidOf(tr as never, 'it', state, null, { ...none, own }, own.length ? [] : file)!, tr as never, 'it');
    const declared = verdict({ kind: 'goal', label: 'Six minerals' }, { kind: 'time', label: 'the renders are over' });
    expect(words(declared)).toBe('chat.standing.waitsFor the renders are over');
    expect(words(undefined)).toBe('localWait.short.process');
    // The line over the field says the same, and until when.
    const own = [{ key: 'local:1', kind: 'local' as const, text: 'Waiting for the file ready.txt to exist', until: 'until 03:00', expired: false }];
    expect(words(declared, own)).toBe('chat.standing.waitsFor the renders are over');
    expect(saidOf(tr as never, 'it', declared, null, { ...none, own }, [])?.until).toBe('until 03:00');
  });
});

describe('CHAT-CLOSE-02: who is waited for, on the row', () => {
  const card = (id: string) => ({ id, openerTopicId: 't1', status: 'todo', dispatchState: null }) as unknown as BoardTask;
  const left = (...handedCards: string[]) => ({ phase: 'undeclared', waits: [], handoff: null, handedCards }) as CloseState;
  test('a card left to the board is no wait, one opened after it is', () => {
    const board = [card('left'), card('new')];
    expect(waitsForCard(board, 't1', undefined)).toBe(true);
    expect(waitsForCard(board, 't1', left('left'))).toBe(true);
    expect(waitsForCard(board, 't1', left('left', 'new'))).toBe(false);
    expect(waitsForCard(board, 't2', undefined)).toBe(false);
  });
  test('a chat the one that started it follows waits, and asks the person nothing', () => {
    const state = verdict({ kind: 'parent', label: 'The game' });
    expect(standsWaiting({ ...rest, state })).toBe(true);
    expect(askOfOwner(state, 'The game')).toBeNull();
  });
});
