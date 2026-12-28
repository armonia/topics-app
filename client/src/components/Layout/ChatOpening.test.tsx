/**
 * A chat waiting for its code shows the transcript's skeleton, never an empty pane.
 *
 * @covers TOPIC-FIRST-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatOpening } from './ChatOpening';

const drawn = (topicId: string) => renderToStaticMarkup(<ChatOpening topicId={topicId} sessionKey={`k-${topicId}`} isMobile={false} />);

describe('a chat whose code is not here yet', () => {
  test('a chat with messages shows the skeleton', () => {
    expect(drawn('t1')).toContain('data-testid="chat-skeleton"');
  });

  test('a chat not written yet shows no bubbles', () => {
    expect(drawn('draft:1')).not.toContain('chat-skeleton');
  });
});
