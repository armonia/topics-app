/**
 * The column is measured in the frame and not in the commit: as many commits as
 * there are, one pass, and the rows still travel from where they were seen.
 *
 * @covers FEEDCOST-11
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetReducedMotionCache } from '../../lib/reducedMotion';
import { mount } from '../../test/reactHarness';
import { useSidebarRowFlip } from './useSidebarRowFlip';

const g = globalThis as Record<string, unknown>;
const saved = { ResizeObserver: g.ResizeObserver };

/** Speaks when the test says the frame has been laid out, if anything was observed afresh. */
class FrameObserver {
  static all: FrameObserver[] = [];
  private fresh = false;
  constructor(private readonly tell: () => void) { FrameObserver.all.push(this); }
  observe(): void { this.fresh = true; }
  unobserve(): void {}
  disconnect(): void { this.fresh = false; }
  static frame(): void {
    for (const o of FrameObserver.all) if (o.fresh) { o.fresh = false; o.tell(); }
  }
}

let reads = 0;
let moved: [string, string][] = [];
let order: string[] = [];

const rows = new Map(['a', 'b', 'c'].map((id) => [id, {
  parentElement: null as unknown,
  closest: () => null,
  getBoundingClientRect() { reads += 1; return { top: 30 * order.indexOf(id), width: 200, height: 30 }; },
  animate(frames: { transform?: string }[]) {
    moved.push([id, String(frames[0]?.transform)]);
    return { finished: new Promise(() => {}), cancel() {}, effect: null };
  },
}]));
const column = {
  scrollTop: 0,
  getBoundingClientRect() { reads += 1; return { top: 0, width: 200, height: 90 }; },
  querySelectorAll: (selector: string) => (selector.includes('treeitem') ? order.map((id) => rows.get(id)) : []),
};
for (const row of rows.values()) row.parentElement = column;
const root = { current: column as unknown as HTMLElement };

function Column(): null {
  useSidebarRowFlip(root);
  return null;
}

beforeEach(() => {
  resetReducedMotionCache();
  g.ResizeObserver = FrameObserver;
  FrameObserver.all = [];
  reads = 0; moved = []; order = ['a', 'b', 'c'];
});
afterEach(() => {
  g.ResizeObserver = saved.ResizeObserver;
  resetReducedMotionCache();
});

describe('the rows of the column', () => {
  test('three commits in a frame are one measure, of the column and its rows', () => {
    const list = mount(<Column />);
    list.rerender();
    list.rerender();
    expect(reads).toBe(0);
    FrameObserver.frame();
    expect(reads).toBe(4);
    list.unmount();
  });

  test('a row that changed place between two frames travels from where it was seen', () => {
    const list = mount(<Column />);
    FrameObserver.frame();
    expect(moved).toEqual([]);
    order = ['b', 'a', 'c'];
    list.rerender();
    order = ['c', 'a', 'b'];
    list.rerender();
    FrameObserver.frame();
    expect(moved).toEqual([['c', 'translateY(60px)'], ['a', 'translateY(-30px)'], ['b', 'translateY(-30px)']]);
    list.unmount();
  });
});
