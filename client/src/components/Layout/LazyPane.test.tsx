/** @covers ARCHIVE-BOOT-01 */
import { afterEach, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { __resetReopened, startReopening } from '../../state/reopenings';
import { ReopenedChat } from './LazyPane';

afterEach(() => { __resetReopened(); });

test('a chat that could not be reopened says so in place of its messages, and only then', async () => {
  const draw = () => renderToStaticMarkup(<ReopenedChat topicId="a">messages</ReopenedChat>);
  expect(draw()).toBe('messages');
  startReopening('a', async () => 'failed', () => {});
  expect(draw()).toBe('messages');
  await Promise.resolve();
  await Promise.resolve();
  expect(draw()).toContain('chat-reopen-retry');
  expect(draw()).not.toContain('messages');
});
