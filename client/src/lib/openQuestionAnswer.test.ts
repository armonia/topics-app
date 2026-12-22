/** @covers OPENQ-07 */
import { describe, expect, test } from 'bun:test';
import { openQuestionAnswerText, parseOpenQuestionAnswer } from './openQuestionAnswer';
import type { OpenQuestion } from '../types';

const q = { id: '6e156e41-aaaa-bbbb-cccc-000000000000', topicId: 't', question: 'Which database?', options: [] } as unknown as OpenQuestion;

describe('open question answer text', () => {
  test('the agent text carries the id, the person reads question and answer only', () => {
    const text = openQuestionAnswerText(q, 'Postgres');
    expect(text).toContain('6e156e41');
    expect(parseOpenQuestionAnswer(text)).toEqual({ question: 'Which database?', answer: 'Postgres' });
  });

  test('an answer sent in Italian before the fixed wording still reads the same', () => {
    expect(parseOpenQuestionAnswer('Risposta alla domanda aperta 6e156e41 «Rilancio?»: sì')).toEqual({ question: 'Rilancio?', answer: 'sì' });
  });

  test('an ordinary message is left alone', () => {
    expect(parseOpenQuestionAnswer('please answer the open question')).toBeNull();
  });
});

describe('answerOpenQuestion does not wait for the end of the agent turn', () => {
  test('a send that never settles still closes the question', async () => {
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: unknown) => { calls.push(String(url)); return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }); }) as typeof fetch;
    try {
      const { answerOpenQuestion } = await import('./openQuestionAnswer');
      const ok = await answerOpenQuestion(q, 'topic:x', 'Postgres', () => new Promise<boolean>(() => {}));
      expect(ok).toBe(true);
      expect(calls.some((u) => u.includes('open-questions'))).toBe(true);
    } finally { globalThis.fetch = real; }
  });
});

describe('topic preview of an answer', () => {
  test('reads question → choice, without the id', async () => {
    const { cleanPreviewText } = await import('../state/topicPreviews');
    expect(cleanPreviewText(openQuestionAnswerText(q, 'Postgres'))).toBe('Which database? → Postgres');
  });
});
