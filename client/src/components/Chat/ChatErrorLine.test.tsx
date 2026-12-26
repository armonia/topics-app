/**
 * The chat's error line during an outage and with the server connected.
 *
 * @covers CHAT-NETERR-01
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount, type Harness, type HostNode } from '../../test/reactHarness';
import { ChatErrorLine } from './ChatErrorLine';
import { connectionProgress } from '../../lib/connectionProgress';
import { chatFailure } from '../../lib/chatNetworkError';

let harness: Harness | null = null;
beforeEach(() => { connectionProgress.reset(); connectionProgress.opened(Date.now()); });
afterEach(() => { harness?.unmount(); harness = null; connectionProgress.reset(); });

const host = (h: Harness, id: string): HostNode | undefined => h.last().hosts.find((n) => n.props['data-testid'] === id);
const draw = (error: string, onResend = () => {}) => (harness = mount(createElement(ChatErrorLine, { error, sessionKey: 's', onResend })));
const cut = () => chatFailure('s', new TypeError('Load failed'), 'reply', 'x');

describe('the chat error line', () => {
  test('with the server connected it says what failed, in words, and offers Retry', () => {
    let retried = 0;
    const h = draw(chatFailure('s', new TypeError('Failed to fetch'), 'reply', 'x', () => { retried++; }));
    const drawn = JSON.stringify(h.last().hosts.map((n) => n.props.children));
    expect(drawn).not.toContain('Failed to fetch');
    expect(drawn).toContain('La risposta si è interrotta'); // allow-italian: the sentence on screen
    (host(h, 'chat-error-retry')!.props.onClick as () => void)();
    expect(retried).toBe(1);
  });

  test('a restarting server draws nothing: the connection notice says it', () => {
    connectionProgress.serverRestarting();
    expect(host(draw(cut()), 'chat-error')).toBeUndefined();
  });

  test('a dropped link draws nothing', () => {
    connectionProgress.lost(Date.now(), 3_000);
    expect(host(draw(cut()), 'chat-error')).toBeUndefined();
  });

  test('an error the server wrote is still drawn during an outage', () => {
    connectionProgress.lost(Date.now(), 3_000);
    expect(host(draw('quota exhausted'), 'chat-error')).toBeDefined();
  });

  test('retrying an undelivered answer sends what the composer still holds', () => {
    let resent = 0;
    const h = draw(chatFailure('s', new TypeError('Load failed'), 'answer', 'x'), () => { resent++; });
    (host(h, 'chat-error-retry')!.props.onClick as () => void)();
    expect(resent).toBe(1);
  });
});
