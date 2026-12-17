/** @covers MACHINE-38 MACHINE-40 */
import { describe, it, expect } from 'bun:test';
import { cardWeightLabel } from './cardWeightLabel';

const res = (memMB: number) => ({ taskId: 'a', procs: 2, memMB, cpuPct: 12, diskReadKBs: 512, diskWriteKBs: 512, top: [] });

describe('cardWeightLabel', () => {
  it('shows the measured weight of the card and its peak', () => {
    expect(cardWeightLabel([{ taskId: 'a', memMB: 142, peakMB: 310 }], 'a')).toEqual({ text: '142 MB', peak: '310 MB', usage: null });
    expect(cardWeightLabel([{ taskId: 'a', memMB: 1500, peakMB: 1200 }], 'a')).toEqual({ text: '1.5 GB', peak: '1.5 GB', usage: null });
  });
  it('says nothing while the card is unmeasured', () => {
    expect(cardWeightLabel([], 'a')).toBeNull();
    expect(cardWeightLabel(undefined, 'a')).toBeNull();
    expect(cardWeightLabel(undefined, 'a', [{ ...res(0) }])).toBeNull();
  });
  it('a card with no check still has a weight: the processes in its worktree', () => {
    expect(cardWeightLabel(undefined, 'a', [res(46)])).toEqual({ text: '46 MB', peak: '46 MB', usage: { procs: 2, cpu: '12%', disk: '1 MB/s' } });
  });
  it('the larger reading wins, the check peak stays the peak', () => {
    expect(cardWeightLabel([{ taskId: 'a', memMB: 900, peakMB: 1400 }], 'a', [res(950)])?.text).toBe('950 MB');
    expect(cardWeightLabel([{ taskId: 'a', memMB: 900, peakMB: 1400 }], 'a', [res(950)])?.peak).toBe('1.4 GB');
  });
});
