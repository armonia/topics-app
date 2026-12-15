/**
 * The path census names the group that grows (card 1e158148): it must credit each
 * path to the nearest testid and the lucide class of its svg, and the plan must
 * honour a one-minute series on a long run.
 *
 * @covers LEAK-01
 */
import { describe, test, expect } from 'bun:test';
import { pathCensus, samplingPlan } from './devHeapProbe';

function path(testid: string | null, svgClass: string): Element {
  return {
    closest: (sel: string) =>
      sel === 'svg'
        ? ({ getAttribute: () => svgClass } as unknown as Element)
        : testid === null ? null : ({ getAttribute: () => testid } as unknown as Element),
  } as unknown as Element;
}

function doc(paths: Element[]): Document {
  return { querySelectorAll: () => paths as unknown as NodeListOf<Element> } as unknown as Document;
}

describe('pathCensus', () => {
  test('groups by testid and lucide icon, descending', () => {
    const c = pathCensus(doc([
      path('card-origin', 'lucide lucide-bot'),
      path('card-origin', 'lucide lucide-bot'),
      path(null, 'plain'),
    ]));
    expect(c.paths).toBe(3);
    expect(c.perGroup).toEqual({ 'card-origin | lucide-bot': 2, '(none) | (plain)': 1 });
  });
});

describe('samplingPlan everySeconds', () => {
  test('one-minute series on a long run', () => {
    expect(samplingPlan(60, 60)).toEqual({ everyMs: 60_000, samples: 61 });
  });
  test('ignored on a short run', () => {
    expect(samplingPlan(10, 60)).toEqual({ everyMs: 30_000, samples: 31 });
  });
});
