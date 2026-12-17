/** @covers MACHINE-43 */
import { describe, it, expect } from 'bun:test';
import { testQueueLabel } from './testQueueLabel';

describe('testQueueLabel', () => {
  it('counts the heavy checks and weighs the local ones', () => {
    expect(testQueueLabel({
      entries: [
        { taskId: 'a', name: 'touched-tests', where: 'local', memMB: 1400, p50PeakMB: 700 },
        { taskId: 'b', name: 'touched-tests', where: 'offloaded', memMB: null, p50PeakMB: 1500 },
      ],
      localMB: 1400,
      localMaxMB: 1000,
    })).toEqual({ count: 2, mem: '1.4 GB', local: 1, offloaded: 1, max: '1.0 GB' });
  });
  it('an empty queue shows nothing', () => {
    expect(testQueueLabel({ entries: [], localMB: 0, localMaxMB: 1000 })).toBeNull();
    expect(testQueueLabel(undefined)).toBeNull();
  });
});
