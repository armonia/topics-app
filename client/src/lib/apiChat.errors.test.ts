/**
 * The chat API turns an error response into one sentence, never the raw JSON body.
 *
 * @covers UPDATER-04
 */
import { describe, expect, test } from 'bun:test';
import { chatApi } from './apiChat';

function answering(status: number, body: string) {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
  return () => { globalThis.fetch = original; };
}

describe('chatApi error responses', () => {
  test('editMessage and regenerateMessage throw the sentence inside a JSON envelope', async () => {
    const restore = answering(503, JSON.stringify({ error: 'Il server si sta riavviando', code: 'restarting' }));
    try {
      const edit = await chatApi.editMessage('m1', 'testo').catch((e: Error) => e);
      expect((edit as Error).message).toBe('Il server si sta riavviando');
      const regenerated = await chatApi.regenerateMessage('m1').catch((e: Error) => e);
      expect((regenerated as Error).message).toBe('Il server si sta riavviando');
    } finally { restore(); }
  });

  test('a plain-text body is passed through untouched', async () => {
    const restore = answering(502, 'Bad gateway');
    try {
      const regenerated = await chatApi.regenerateMessage('m1').catch((e: Error) => e);
      expect((regenerated as Error).message).toBe('Bad gateway');
    } finally { restore(); }
  });
});
