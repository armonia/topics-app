/**
 * @covers USAGE-02
 *
 * The detail under a message splits its consumption into "cache" and the rest
 * with the cache-read rate of THE MESSAGE'S MODEL: 0.05x on Opus 5.5, 0.1x where
 * the model is unknown. The bubble has to hand the model down to both of its
 * rows, the finished one and the one under a turn stopped on a question: without
 * it the waiting row split at 0.1 while the finished row of the same turn split
 * at 0.05.
 *
 * `renderToStaticMarkup` opens no popover: the bubble is read for the model it
 * hands down, the split for the rows that model gives.
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { metaDetail } from './metaDetail';
import { t } from '../../lib/i18n';
import { MessageBubble } from './MessageBubble';
import type { ChatMessage, Topic } from '../../types';

const topic = { id: 't1', name: 'x', sessionKey: 'topic:x' } as Topic;
const noop = () => {};

/** A cache-heavy Opus 5.5 turn: 900k of its 1M prompt tokens read from the cache. */
const usage: Partial<ChatMessage> = {
  role: 'assistant', content: 'ok', model: 'claude-opus-5-5',
  usagePromptTokens: 1_000_000, cacheReadTokens: 900_000, cacheCreationTokens: 0, cacheCreation1hTokens: 0,
  usageCompletionTokens: 1_000, costCents: 100, latencyMs: 4_000,
};

function markup(msg: Partial<ChatMessage>): string {
  const full = { id: 'msg-1', timestamp: '2026-10-24T10:00:00.000Z', ...msg } as ChatMessage;
  return renderToStaticMarkup(
    <MessageBubble
      msg={full} idx={1} topic={topic} copiedMsgId={null} isCompact={false} fontSize={14}
      onReply={noop} onCopy={noop} onTogglePin={noop} onEdit={noop} isLast
    />,
  );
}

const cacheRow = (model?: string) =>
  metaDetail({ promptTokens: usage.usagePromptTokens, completionTokens: usage.usageCompletionTokens, costCents: usage.costCents, cacheReadTokens: usage.cacheReadTokens, cacheCreationTokens: 0, cacheCreation1hTokens: 0, model }, '4s', 'it', (k, v) => t(k, 'it', v))
    .find((r) => r.label === 'Riletti dalla cache')?.value;

describe('the cost split uses the message model', () => {
  test('Opus 5.5 reads at 0.05x: 900k reread are 30% of the turn', () => {
    expect(cacheRow('claude-opus-5-5')).toBe('900.000 (30% del consumo)');
  });

  test('without a model the split falls back to 0.1x', () => {
    expect(cacheRow()).toBe('900.000 (46% del consumo)');
  });

  test('the finished row and the one of a turn stopped on a question both know the model', () => {
    expect(markup(usage)).toContain('title="Opus 5.5"');
    const waiting = markup({
      ...usage,
      partial: true,
      toolCalls: [{ id: 'ask-1', name: 'AskUserQuestion', args: {}, status: 'waiting_for_input' }],
    } as Partial<ChatMessage>);
    expect(waiting).toContain('data-testid="message-meta-footer"');
    expect(waiting).toContain('title="Opus 5.5"');
  });
});
