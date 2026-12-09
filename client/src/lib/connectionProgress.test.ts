/**
 * @covers CONNECTION-PROGRESS-01
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { connectionProgress, describeConnection, formatElapsed, RESYNC_STEPS, RESYNC_SHOW_MAX_MS } from './connectionProgress';

const view = (now: number) => describeConnection(connectionProgress.get(), now);

describe('connectionProgress: the phases a reconnection goes through', () => {
  beforeEach(() => connectionProgress.reset());

  it('first boot reads as connecting, then a healthy boot shows nothing', () => {
    connectionProgress.attempting(0);
    // The first dial is not counted as a retry; its clock starts with it.
    expect(view(4_000)).toMatchObject({ phase: 'connecting', attempt: 0, sinceS: 4 });
    connectionProgress.opened(10);
    connectionProgress.welcomed('2.4.0');
    connectionProgress.stateLoaded();
    // Never announced: the three steps are not flashed on a fast boot.
    expect(view(20)).toBeNull();
  });

  it('a loss walks reconnecting, offline, then the resync steps N of 3, then nothing', () => {
    connectionProgress.opened(0);
    connectionProgress.welcomed('2.4.0');
    connectionProgress.stateLoaded();

    connectionProgress.lost(1_000, 1_000);
    connectionProgress.announce();
    expect(view(1_500)).toMatchObject({ phase: 'reconnecting', sinceS: 0, attempt: 0, retryInS: 1 });

    connectionProgress.attempting(0);
    expect(view(2_000)).toMatchObject({ phase: 'reconnecting', attempt: 1, retryInS: null });
    connectionProgress.lost(2_100, 2_000);
    // The clock runs from the FIRST loss, not from the last failed attempt.
    expect(view(4_100)).toMatchObject({ sinceS: 3, retryInS: 0 });

    // Ten seconds without a socket read as unreachable even before the hook's timer says so.
    expect(view(11_000)?.phase).toBe('offline');
    connectionProgress.offline();
    connectionProgress.attempting(0);
    connectionProgress.lost(12_000, 4_000);
    expect(view(12_000)).toMatchObject({ phase: 'offline', attempt: 2, retryInS: 4 });

    connectionProgress.opened(20_000);
    expect(view(20_000)).toMatchObject({ phase: 'resync', step: 2 });
    connectionProgress.welcomed('2.4.0');
    expect(view(20_001)).toMatchObject({ phase: 'resync', step: 3, serverUpdatedTo: null });
    connectionProgress.stateLoaded();
    expect(view(20_002)).toBeNull();
    expect(RESYNC_STEPS).toBe(3);
  });

  it('a restart notice names the outage, and a new version is named on the way back', () => {
    connectionProgress.opened(0);
    connectionProgress.welcomed('2.4.0');
    connectionProgress.stateLoaded();

    connectionProgress.serverRestarting();
    connectionProgress.lost(1_000, 1_000);
    connectionProgress.announce();
    expect(view(1_000)?.phase).toBe('serverRestarting');
    connectionProgress.offline();
    // The restart outranks «unreachable»: it says why.
    expect(view(15_000)?.phase).toBe('serverRestarting');

    connectionProgress.opened(16_000);
    connectionProgress.welcomed('2.5.0');
    expect(view(16_000)).toMatchObject({ phase: 'resync', step: 3, serverUpdatedTo: '2.5.0' });
    expect(connectionProgress.get().serverRestarting).toBe(false);
  });

  it('a resync that never completes stops being shown', () => {
    connectionProgress.opened(0);
    connectionProgress.lost(1_000, 1_000);
    connectionProgress.announce();
    connectionProgress.opened(2_000);
    expect(view(2_000)?.phase).toBe('resync');
    expect(view(2_000 + RESYNC_SHOW_MAX_MS + 1)).toBeNull();
  });

  it('retry now calls the reconnect the hook registered', () => {
    let calls = 0;
    connectionProgress.setRetryNow(() => { calls++; });
    connectionProgress.retryNow();
    expect(calls).toBe(1);
  });
});

describe('formatElapsed', () => {
  it('reads seconds, then minutes and padded seconds', () => {
    expect(formatElapsed(42)).toBe('42s');
    expect(formatElapsed(185)).toBe('3m 05s');
  });
});
