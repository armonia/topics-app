/** @covers MACHINE-38 MACHINE-41 */
import { describe, it, expect } from 'bun:test';
import { cardWeightLabel, checkQueueLabel } from './cardWeightLabel';

describe('cardWeightLabel', () => {
  it('shows the measured weight of the card and its peak', () => {
    expect(cardWeightLabel([{ taskId: 'a', memMB: 142, peakMB: 310 }], 'a')).toEqual({ text: '142 MB', peak: '310 MB' });
    expect(cardWeightLabel([{ taskId: 'a', memMB: 1500, peakMB: 1200 }], 'a')).toEqual({ text: '1.5 GB', peak: '1.5 GB' });
  });
  it('says nothing while the card is unmeasured', () => {
    expect(cardWeightLabel([], 'a')).toBeNull();
    expect(cardWeightLabel(undefined, 'a')).toBeNull();
  });
});

describe('checkQueueLabel', () => {
  it('names the waiting checks and their memory, and hides an empty queue', () => {
    expect(checkQueueLabel({ waiting: 2, running: 1, waitingMemMB: 2400 })).toEqual({ waiting: 2, running: 1, mem: '2.4 GB' });
    expect(checkQueueLabel({ waiting: 0, running: 1, waitingMemMB: 0 })).toBeNull();
  });
});
