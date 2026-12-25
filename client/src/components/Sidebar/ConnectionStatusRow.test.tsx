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
    connectionProgress.lost(now - 3_000, 7_000);
    expect(html()).toContain('data-phase="reconnecting"');
    expect(html(), 'the first retry is not counted yet').toMatch(/3s<\/span>/);
    connectionProgress.attempting(now);
    connectionProgress.attempting(now);
    connectionProgress.lost(now, 4_000);
    expect(html(), 'from the second on: its number and the countdown').toMatch(/ 2 · [^<]*4s/);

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

  test('every phase draws the same three lines: no layout swaps between phases', () => {
    const now = Date.now();
    const shapes: string[] = [];
    const shape = () => {
      const h = html();
      // Count the structural slots, not the words: title line, bar slot, detail line, button.
      shapes.push([/class="flex h-6 /.test(h), /class="flex h-1 gap-1/.test(h), /data-testid="ws-connection-detail"[^>]*truncate/.test(h), /aria-label="[^"]+"/.test(h)].join());
    };
    connectionProgress.attempting(now - 2_000); shape();
    connectionProgress.opened(now); connectionProgress.lost(now - 3_000, 4_000); shape();
    connectionProgress.offline(); shape();
    connectionProgress.serverRestarting(); shape();
    connectionProgress.opened(now); shape();
    connectionProgress.refused(now); shape();
    expect(new Set(shapes).size).toBe(1);
    expect(shapes[0]).toBe('true,true,true,true');
  });

  test('the cached-data notice is a phase of the same pill, only while the socket is up', () => {
    const cached = (notice: string | null) => renderToStaticMarkup(React.createElement(ConnectionStatusRow, { padLeft: 8, padRight: 8, dataNotice: notice }));
    connectionProgress.opened(Date.now());
    connectionProgress.stateLoaded();
    expect(cached('Server unreachable')).toContain('data-phase="cachedData"');
    expect(cached(null)).toBe('');
    connectionProgress.lost(Date.now() - 3_000, 1_000);
    expect(cached('Server unreachable'), 'a link alarm wins over the data notice').toContain('data-phase="reconnecting"');
  });
});
