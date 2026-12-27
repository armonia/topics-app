/** @covers OPENQ-13 */
import { describe, expect, test } from 'bun:test';
import { holdsSecretAnswer } from './secretAnswer';

describe('a free answer that is a secret', () => {
  test('is recognised by what the question asks', () => {
    for (const q of ['What is the admin password?', 'Incolla il token del bot', 'Qual è il codice di verifica?', 'Which API key should I use?']) {
      expect([q, holdsSecretAnswer(q, 'x')]).toEqual([q, true]);
    }
  });

  test('is recognised by its own shape', () => {
    for (const text of ['ghp_0123456789abcdefghijklmnopqrstuv', 'password: hunter2', '482913', 'Xk9!fQ2#mLp7']) {
      expect([text, holdsSecretAnswer('Anything else?', text)]).toEqual([text, true]);
    }
  });

  test('leaves ordinary sentences and names alone', () => {
    for (const text of ['call it drafts, not notes', 'client/src/lib/Draft2.ts', 'port 3000', 'https://example.com/A1?b=2']) {
      expect([text, holdsSecretAnswer('How should we name the code style?', text)]).toEqual([text, false]);
    }
  });
});
