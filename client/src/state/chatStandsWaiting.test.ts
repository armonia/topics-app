/** @covers LAYOUT-51, CHAT-WORK-02 */
import { describe, expect, test } from 'bun:test';
import type { CloseState, CloseWait } from '../../../shared/close-state';
import { saidOf, saidWords, type WaitFacts } from './chatSaid';
import type { BoardTask } from '../lib/board';
import { awaitsCard, standsWaiting, type StandingFacts } from './chatStandsWaiting';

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
  test('a card left to the board is no wait of its chat, one opened later is', () => {
    const board = [{ id: 'check', status: 'todo', openerTopicId: 'a' }, { id: 'other', status: 'todo', openerTopicId: 'b' }] as BoardTask[];
    const handed = { ...verdict(), handedCards: ['check'] };
    expect([awaitsCard(board, 'a', undefined), awaitsCard(board, 'a', handed), awaitsCard(board, 'b', handed)]).toEqual([true, false, true]);
    expect(awaitsCard([...board, { id: 'later', status: 'todo', openerTopicId: 'a' } as BoardTask], 'a', handed)).toBe(true);
  });
  test('a sub-agent at rest names the chat that follows it, unless it asks the person or works', () => {
    const tr = (key: string, vars?: Record<string, unknown>) => [key, ...Object.values(vars ?? {})].join(' ');
    const none: WaitFacts = { agents: 0, atWork: 0, commands: 0, questions: 0, agentNames: [], own: [], resuming: false };
    const followed = (kind: CloseWait['kind']) => ({ ...verdict({ kind, label: 'Appigli' }), followedBy: { topicId: 'p', name: 'Gioco' } });
    const card = { key: 'c', kind: 'card', label: 'Appigli', count: 1 };
    const text = (...a: Parameters<typeof saidOf> extends [unknown, unknown, ...infer R] ? R : never) => saidOf(tr as never, 'it', ...a)?.text;
    expect(text(followed('card'), null, none, [card])).toBe('chat.standing.followedBy Gioco');
    expect(text(followed('question'), null, none, [card])).toBe('chat.standing.questionsOne 1');
    expect(text(followed('card'), null, { ...none, agents: 1, atWork: 1, agentNames: ['Spigolo'] }, [card])).toBe('chat.now.agentNamed Spigolo');
    expect(text(followed('card'), null, none, [{ ...card, kind: 'monitor' }])).toBe('chat.standing.waitsFor Appigli');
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
    const person = (label: string) => saidOf(tr as never, 'it', verdict({ kind: 'person', label }), 'Attilio Cianci', none, []);
    expect([person('Attilio: sì alla mail')?.fact, person('Attilio: sì alla mail')?.text]).toEqual(['needs-you', 'chat.standing.asksYou sì alla mail']);
    expect([person('Laura: il girato')?.fact, person('chat madre: il via, dopo Attilio')?.fact, person('Attilione: x')?.fact]).toEqual(['waiting', 'waiting', 'waiting']);
  });
});
