/**
 * @covers CONNECTION-PROGRESS-01
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { connectionProgress, describeConnection, OUTAGE_QUIET_MS, RESYNC_SHOW_MAX_MS } from './connectionProgress';

const view = (now: number) => describeConnection(connectionProgress.get(), now);

describe('connectionProgress: the phases a connection goes through', () => {
  beforeEach(() => connectionProgress.reset());

  it('first boot reads as connecting with its own clock, a healthy boot shows nothing', () => {
    connectionProgress.attempting(0);
    expect(view(500), 'a first dial still in flight says nothing yet').toBeNull();
    expect(view(4_000)).toMatchObject({ phase: 'connecting', attempt: 0, sinceS: 4 });
    connectionProgress.opened(10);
    connectionProgress.welcomed('2.4.0');
    expect(view(20), 'no resync flashed on a boot').toBeNull();
  });

  it('a first dial that fails and recovers in the quiet time says nothing, a longer one is named', () => {
    connectionProgress.attempting(0);
    connectionProgress.lost(200, 1_000);
    expect(view(OUTAGE_QUIET_MS - 1)).toBeNull();
    expect(view(OUTAGE_QUIET_MS)).toMatchObject({ phase: 'connecting', sinceS: 2 });
  });

  it('a drop that ends in the quiet time shows neither the loss nor the resync, whatever the reason', () => {
    connectionProgress.opened(0);
    connectionProgress.serverRestarting();
    connectionProgress.lost(10_000, 1_000);
    expect(view(10_000 + OUTAGE_QUIET_MS - 1)).toBeNull();
    connectionProgress.opened(10_000 + OUTAGE_QUIET_MS - 1);
    expect(view(10_000 + OUTAGE_QUIET_MS)).toBeNull();
  });

  it('a loss: reconnecting, retries counted from the first loss, offline, resync, back', () => {
    connectionProgress.opened(0);
    connectionProgress.lost(1_000, 1_000);
    expect(view(1_500), 'not yet').toBeNull();
    expect(view(3_000)).toMatchObject({ phase: 'reconnecting', sinceS: 2, attempt: 0 });
    connectionProgress.attempting(2_000);
    expect(view(3_000)).toMatchObject({ attempt: 1, retryInS: null });
    connectionProgress.lost(2_100, 2_000);
    expect(view(4_100), 'the clock runs from the first loss').toMatchObject({ sinceS: 3, retryInS: 0 });
    connectionProgress.offline();
    connectionProgress.lost(12_000, 4_000);
    expect(view(12_000), 'a failed retry keeps «offline»').toMatchObject({ phase: 'offline', retryInS: 4 });

    connectionProgress.opened(20_000);
    expect(view(20_000)).toMatchObject({ phase: 'resync', step: 2 });
    connectionProgress.welcomed('2.4.0');
    expect(view(20_001)).toMatchObject({ phase: 'resync', step: 3, serverUpdatedTo: null });
    connectionProgress.stateLoaded();
    expect(view(20_002)).toBeNull();
  });

  it('a new outage does not inherit the clock of an old one (guest: no ui-state:init ever)', () => {
    connectionProgress.opened(0);
    connectionProgress.lost(1_000, 1_000);
    connectionProgress.attempting(2_000);
    connectionProgress.opened(2_500);
    // Never resynced. Two hours later the link drops again.
    connectionProgress.lost(7_200_000, 1_000);
    expect(view(7_202_500)).toMatchObject({ phase: 'reconnecting', sinceS: 2, attempt: 0 });
  });

  it('a restart notice names the outage, and the new version is named on the way back', () => {
    connectionProgress.opened(0);
    connectionProgress.welcomed('2.4.0');
    connectionProgress.serverRestarting();
    connectionProgress.lost(1_000, 1_000);
    connectionProgress.offline();
    expect(view(15_000)?.phase, 'the restart outranks «unreachable»').toBe('serverRestarting');
    connectionProgress.opened(16_000);
    connectionProgress.welcomed('2.5.0');
    expect(view(16_000)).toMatchObject({ phase: 'resync', step: 3, serverUpdatedTo: '2.5.0' });
  });

  it('a revoked device is final: said at once, no countdown', () => {
    connectionProgress.opened(0);
    connectionProgress.refused(1_000);
    expect(view(1_000)).toMatchObject({ phase: 'refused', retryInS: null });
  });

  it('retry now leaves offline and forgets the backoff', () => {
    connectionProgress.opened(0);
    connectionProgress.lost(1_000, 8_000);
    connectionProgress.offline();
    connectionProgress.connecting();
    expect(view(12_000)).toMatchObject({ phase: 'reconnecting', attempt: 0, retryInS: null, sinceS: 11 });
  });

  it('a resync that never completes stops being shown', () => {
    connectionProgress.opened(0);
    connectionProgress.lost(1_000, 1_000);
    connectionProgress.opened(4_000);
    expect(view(4_000)?.phase).toBe('resync');
    expect(view(4_000 + RESYNC_SHOW_MAX_MS + 1)).toBeNull();
  });
});
