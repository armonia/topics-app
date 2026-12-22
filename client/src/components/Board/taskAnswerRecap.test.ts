/** @covers OPENQ-06 */
import { describe, expect, test } from 'bun:test';
import { answeredQuestionOf } from './taskAnswerRecap';

const asked = { content: 'Come procedo?\n\n```question\nCome procedo?\n- Rilancialo da solo\n- Lo faccio io\n```' };

describe('answeredQuestionOf', () => {
  test('a person picking an option reads as question and choice', () => {
    expect(answeredQuestionOf(asked, { content: 'Rilancialo da solo', author: 'user', quiet: false })).toEqual({ question: 'Come procedo?', answer: 'Rilancialo da solo' });
  });
  test('a free note or an agent row stays as it is', () => {
    expect(answeredQuestionOf(asked, { content: 'boh', author: 'user', quiet: false })).toBeNull();
    expect(answeredQuestionOf(asked, { content: 'Lo faccio io', author: 'agent:x', quiet: false })).toBeNull();
    expect(answeredQuestionOf(null, { content: 'Lo faccio io', author: 'user', quiet: false })).toBeNull();
  });
});
