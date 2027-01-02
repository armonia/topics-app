/** @covers ARCHIVE-BOOT-01 */
import { afterEach, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { __resetReopened, startReopening } from '../../state/reopenings';
import { MissingChat } from '../Layout/LazyPane';
import { ReopenStrip } from './ReopenStrip';

afterEach(() => { __resetReopened(); });

test('the row is there only for a reopening that failed, and says the reason of the server', async () => {
  const strip = () => renderToStaticMarkup(<ReopenStrip topicId="a" />);
  expect(strip()).toBe('');
  startReopening('a', async () => ({ found: 'failed', reason: 'the branch is gone' }));
  expect(strip()).toBe('');
  await Promise.resolve();
  await Promise.resolve();
  expect(strip()).toContain('the branch is gone');
  expect(strip()).toContain('chat-reopen-retry');
  // A tab with no chat to draw has no composer: it says the same words itself.
  expect(renderToStaticMarkup(<MissingChat topicId="a" />)).toContain('the branch is gone');
});
