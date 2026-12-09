/**
 * The detached census is the measuring tool of card f63aed23: if it counts a
 * subtree that went back into the document, or a small one, the series reads
 * as a leak that is not there. These cases pin exactly that.
 *
 * @covers LEAK-01
 */
import { describe, test, expect } from 'bun:test';
import { DetachedTracker, detachedLabel } from './detachedCensus';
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

/** An element with the slice `detachedLabel` reads; `closest` and `querySelector` only know `[data-testid]`. */
interface FakeElement {
  tagName: string;
  id: string;
  parent: FakeElement | null;
  children: FakeElement[];
  getAttribute(name: string): string | null;
  getAttributeNames(): string[];
  closest(selector: string): FakeElement | null;
  querySelector(selector: string): FakeElement | null;
}

function fakeElement(tag: string, attrs: Record<string, string> = {}, children: FakeElement[] = [], id = ''): FakeElement {
  const self: FakeElement = {
    tagName: tag.toUpperCase(),
    id,
    parent: null,
    children,
    getAttribute: (name) => attrs[name] ?? null,
    getAttributeNames: () => Object.keys(attrs),
    closest: () => {
      for (let at: FakeElement | null = self; at; at = at.parent) if (at.getAttribute('data-testid')) return at;
      return null;
    },
    querySelector: () => {
      for (const child of self.children) {
        if (child.getAttribute('data-testid')) return child;
        const nested = child.querySelector('[data-testid]');
        if (nested) return nested;
      }
      return null;
    },
  };
  for (const child of children) child.parent = self;
  return self;
}

const asNode = (el: FakeElement) => el as unknown as Element;

describe('detachedLabel', () => {
  test('a subtree with no test id names the first one inside it, and the parent names itself', () => {
    const body = fakeElement('body');
    const removed = fakeElement('div', {}, [fakeElement('section', {}, [fakeElement('div', { 'data-testid': 'chat-message-list' })])]);
    expect(detachedLabel(asNode(body), asNode(removed))).toBe('?body>div{chat-message-list}');
    expect(detachedLabel(asNode(fakeElement('div', {}, [], 'root')), asNode(removed))).toBe('?div#root>div{chat-message-list}');
  });

  test('a copy made for a flight or an exit is named by its marker', () => {
    const ghost = fakeElement('div', { 'data-card-ghost': '' });
    expect(detachedLabel(asNode(fakeElement('body')), asNode(ghost))).toBe('?body>div[data-card-ghost]');
  });

  test('the owner above and the own test id still win', () => {
    const list = fakeElement('div', { 'data-testid': 'virtuoso-item-list' }, [fakeElement('div')]);
    const row = fakeElement('div', { 'data-index': '3' }, [fakeElement('div', { 'data-testid': 'chat-message' })]);
    expect(detachedLabel(asNode(list.children[0]), asNode(row))).toBe('virtuoso-item-list>div{chat-message}[data-index]');
    expect(detachedLabel(asNode(list), asNode(fakeElement('div', { 'data-testid': 'tool-group-row' })))).toBe('virtuoso-item-list>tool-group-row');
  });
});
