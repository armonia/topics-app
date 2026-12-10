/**
 * The connection row renders the store's phase in words, and nothing at all
 * (not even its padding) when there is nothing to say. Rendered with
 * `renderToStaticMarkup`: no DOM here, the store is set by hand.
 *
 * @covers CONNECTION-PROGRESS-01
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { connectionProgress } from '@/lib/connectionProgress';
import { ConnectionStatusRow } from './ConnectionStatusRow';

const html = () => renderToStaticMarkup(React.createElement(ConnectionStatusRow, { padLeft: 8, padRight: 8 }));

describe('ConnectionStatusRow', () => {
  beforeEach(() => connectionProgress.reset());

  test('connected and resynced: no element, so the phone band reserves no height', () => {
    connectionProgress.opened(Date.now());
    expect(html()).toBe('');
  });

  test('every phase has its own words and data-phase', () => {
    const now = Date.now();
    connectionProgress.attempting(now - 2_000);
    expect(html()).toContain('data-phase="connecting"');

    connectionProgress.opened(now);
    connectionProgress.lost(now, 4_000);
    expect(html()).toContain('data-phase="reconnecting"');
    expect(html()).toMatch(/4s/);

    connectionProgress.offline();
    expect(html()).toContain('data-phase="offline"');

    connectionProgress.serverRestarting();
    expect(html()).toContain('data-phase="serverRestarting"');

    connectionProgress.opened(now);
    expect(html()).toContain('data-phase="resync"');
    expect(html()).toContain('data-testid="ws-resync-bar"');

    connectionProgress.refused(now);
    const refused = html();
    expect(refused).toContain('data-phase="refused"');
    expect(refused, 'a final answer has no countdown').not.toMatch(/\d+s</);
  });
});
