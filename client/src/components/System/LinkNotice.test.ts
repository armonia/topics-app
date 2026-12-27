/** @covers CONNECTION-PROGRESS-01 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { connectionProgress } from '../../lib/connectionProgress';
import { linkWords } from './LinkNotice';

const tr = (key: string, vars: Record<string, string | number> = {}) => [key, ...Object.values(vars)].join(' ');
const say = (now: number, notice: string | null = null) => linkWords(connectionProgress.get(), now, notice, tr);

describe('what the link says', () => {
  beforeEach(() => connectionProgress.reset());

  test('connected and resynced: nothing', () => {
    connectionProgress.opened(Date.now());
    connectionProgress.stateLoaded();
    expect(say(Date.now())).toBeNull();
  });

  test('each phase in one line, and the next try on it', () => {
    const now = Date.now();
    connectionProgress.opened(now - 10_000);
    connectionProgress.lost(now - 3_000, 7_000);
    expect(say(now)).toMatchObject({ phase: 'reconnecting', danger: false, canRetry: true });
    expect(say(now)!.title).toContain('notices.link.retryIn');
    connectionProgress.offline();
    expect(say(now)).toMatchObject({ phase: 'offline', danger: true });
    connectionProgress.refused(now);
    expect(say(now)!.title, 'a final answer has no countdown').toBe('ws.phase.refused');
  });

  test('cached data is said only while the socket is up', () => {
    connectionProgress.opened(Date.now());
    connectionProgress.stateLoaded();
    expect(say(Date.now(), 'Server unreachable')).toMatchObject({ phase: 'cachedData', title: 'Server unreachable' });
  });
});
