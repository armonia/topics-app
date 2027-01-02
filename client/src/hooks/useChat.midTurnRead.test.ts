/**
 * A HISTORY READ IN THE MIDDLE OF A TURN DOES NOT DRAW A CHUNK TWICE.
 *
 * Text that arrives over the socket is buffered until the next animation frame.
 * A read that lands in between answers with a snapshot that already holds the
 * buffered chunk: unless the buffer goes in first, the frame appends it again,
 * and it stays doubled until a refresh.
 *
 * Driven through the real `useChat` (`test/chatPaneHarness.ts`), whose animation
 * frames run only when the test says so.
 *
 * @covers CCPROV-02
 */
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { chat, mountBoth, restoreGlobals, settle, setUp, tearDown } from '../test/chatPaneHarness';
import type { WSMessage } from '../types';

beforeEach(setUp);
afterEach(tearDown);
afterAll(restoreGlobals);

const ROW = 'row-live';

test('a chunk still buffered when the snapshot holding it arrives shows once', async () => {
  const app = mountBoth();
  // The frame straight into the chat's handler: nothing paints until `settle`.
  const hear = (frame: Record<string, unknown>) => app.chat().onWSMessage({ topicId: chat.topic.id, sessionKey: chat.sk, ...frame } as unknown as WSMessage);
  const chunk = (content: string) => hear({ type: 'stream:content_chunk', content });

  hear({ type: 'stream:start', messageId: ROW });
  chunk('f-001 ');
  chunk('f-002 ');
  await settle();
  expect(app.rows().map((r) => r.content)).toEqual(['f-001 f-002 ']);

  chunk('f-003 ');
  // The server holds the three chunks already; the window has painted two.
  const snapshot = [{ id: ROW, role: 'assistant', content: 'f-001 f-002 f-003 ', partial: true, timestamp: '2026-10-08T10:00:00.000Z' }];
  globalThis.fetch = (async () => Response.json({ messages: snapshot, total: 1, isStreaming: true })) as unknown as typeof fetch;
  await app.chat().loadHistory(chat.sk, { fresh: true });
  await settle();
  app.rerender();

  expect(app.rows().map((r) => r.content)).toEqual(['f-001 f-002 f-003 ']);
  app.unmount();
});
