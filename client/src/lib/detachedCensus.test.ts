/**
 * The detached census is the measuring tool of card f63aed23: if it counts a
 * subtree that went back into the document, or a small one, the series reads
 * as a leak that is not there. These cases pin exactly that.
 *
 * @covers LEAK-01
 */
import { describe, test, expect } from 'bun:test';
import { DetachedTracker } from './detachedCensus';
import { samplingPlan } from './devHeapProbe';

function fakeNode(elements: number, connected = false): { isConnected: boolean; getElementsByTagName: () => { length: number } } {
  return { isConnected: connected, getElementsByTagName: () => ({ length: elements }) };
}

describe('DetachedTracker', () => {
  test('a big detached root older than the grace period counts as retained, under its label', () => {
    let now = 0;
    const tracker = new DetachedTracker({ graceMs: 60_000, now: () => now });
    const kept = fakeNode(99);
    tracker.record(kept, 'chat-pane>message-list');
    expect(tracker.report().retained).toBe(0);
    now = 120_000;
    const r = tracker.report();
    expect(r.retained).toBe(1);
    expect(r.retainedNodes).toBe(100);
    expect(r.perOwner['chat-pane>message-list']).toEqual({ roots: 1, nodes: 100, oldestMin: 2 });
  });

  test('a small subtree is never tracked', () => {
    const tracker = new DetachedTracker({ minNodes: 20 });
    tracker.record(fakeNode(3), 'x>tooltip');
    expect(tracker.report().tracked).toBe(0);
  });

  test('a subtree put back into the document is dropped', () => {
    let now = 0;
    const tracker = new DetachedTracker({ now: () => now });
    const moved = fakeNode(50);
    tracker.record(moved, 'a>pane');
    moved.isConnected = true;
    now = 600_000;
    const r = tracker.report();
    expect(r.tracked).toBe(0);
    expect(r.retained).toBe(0);
  });

  test('a full table evicts the oldest and says so', () => {
    const tracker = new DetachedTracker({ cap: 2, graceMs: 0 });
    const nodes = [fakeNode(30), fakeNode(30), fakeNode(30)];
    tracker.record(nodes[0], 'a');
    tracker.record(nodes[1], 'b');
    tracker.record(nodes[2], 'c');
    const r = tracker.report();
    expect(r.tracked).toBe(2);
    expect(r.evicted).toBe(1);
    expect(Object.keys(r.perOwner).sort()).toEqual(['b', 'c']);
  });
});

describe('samplingPlan', () => {
  test('no minutes keeps the fifteen-minute run at 30 s', () => {
    expect(samplingPlan(undefined)).toEqual({ everyMs: 30_000, samples: 31 });
  });

  test('three hours sample every five minutes, first and last included', () => {
    expect(samplingPlan(180)).toEqual({ everyMs: 300_000, samples: 37 });
  });

  test('a run longer than a day is capped at a day', () => {
    expect(samplingPlan(100_000).samples).toBe(289);
  });
});
