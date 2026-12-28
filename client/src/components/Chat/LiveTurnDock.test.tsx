/**
 * The running turn's status dock reads its numbers from the turn's live row,
 * and only from the LAST assistant row: an older partial left by a lost stream
 * end is not the turn.
 *
 * @covers CHAT-LIVEBAR-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LiveTurnDock } from './LiveTurnDock';
import { liveAssistantRow } from './liveTurnRow';
import type { ChatMessage } from '../../types';

const row = (id: string, role: 'user' | 'assistant', partial = false): ChatMessage =>
  ({ id, role, content: '', timestamp: '2026-12-15T00:00:00.000Z', partial } as ChatMessage);

describe('the live turn dock', () => {
  test('the live row is the last assistant row, when it is partial', () => {
    expect(liveAssistantRow([row('u', 'user'), row('a', 'assistant', true)])?.id).toBe('a');
    expect(liveAssistantRow([row('a', 'assistant', true), row('u', 'user')])?.id).toBe('a');
    expect(liveAssistantRow([row('old', 'assistant', true), row('a', 'assistant')])).toBeUndefined();
  });

  test('no turn running, no dock', () => {
    const html = renderToStaticMarkup(
      <LiveTurnDock messages={[row('u', 'user')]} streaming={false} containerRef={{ current: null }} bottomInset={0} sessionKey="s" topicId="t" />,
    );
    expect(html).toBe('');
  });

  test('a running turn with no live row on screen draws the dock, with the turn timer', () => {
    const html = renderToStaticMarkup(
      <LiveTurnDock messages={[row('u', 'user'), row('a', 'assistant', true)]} streaming containerRef={{ current: null }} bottomInset={80} sessionKey="s" topicId="t" />,
    );
    expect(html).toContain('data-testid="live-turn-dock"');
    expect(html).toContain('bottom:calc(80px + var(--chat-row-rise, 0px) + var(--chat-notice-h, 0px))'); // Above the composer, the row that rises over it, and a notice standing on it.
  });

  test('the dock is an opaque band across the column, not a pill over the first words of a line', () => {
    const html = renderToStaticMarkup(
      <LiveTurnDock messages={[row('u', 'user'), row('a', 'assistant', true)]} streaming containerRef={{ current: null }} bottomInset={0} sessionKey="s" topicId="t" />,
    );
    expect(html).toMatch(/data-testid="live-turn-dock"[^>]*class="[^"]*\bleft-0 right-0\b[^"]*chat-measure/);
    expect(html).toMatch(/data-testid="live-turn-dock-band"[^>]*class="[^"]*\bbg-surface\b/);
  });

  test("the dock's loader is not a second transcript loader", () => {
    const html = renderToStaticMarkup(
      <LiveTurnDock messages={[row('u', 'user'), row('a', 'assistant', true)]} streaming containerRef={{ current: null }} bottomInset={0} sessionKey="s" topicId="t" />,
    );
    expect(html).toContain('data-testid="live-turn-dock-indicator"');
    expect(html).not.toContain('data-testid="chat-streaming-indicator"');
  });

  test('the numbers of the running turn are in sight without hovering', () => {
    const html = renderToStaticMarkup(
      <LiveTurnDock messages={[row('u', 'user'), row('a', 'assistant', true)]} streaming containerRef={{ current: null }} bottomInset={0} sessionKey="s" topicId="t" />,
    );
    const numbers = html.match(/<span data-testid="turn-loader-numbers"[^>]*>/)?.[0] ?? '';
    expect(numbers).toContain('data-shown="true"');
    expect(numbers).not.toContain('opacity-0');
    expect(html).toContain('data-testid="turn-timer"');
  });

  test('a turn parked on a question draws no dock', () => {
    const asking = { ...row('a', 'assistant', true), toolCalls: [{ id: 'q', name: 'AskUserQuestion', args: {}, status: 'waiting_for_input' }] } as ChatMessage;
    const html = renderToStaticMarkup(
      <LiveTurnDock messages={[row('u', 'user'), asking]} streaming containerRef={{ current: null }} bottomInset={0} sessionKey="s" topicId="t" />,
    );
    expect(html).toBe('');
  });
});
