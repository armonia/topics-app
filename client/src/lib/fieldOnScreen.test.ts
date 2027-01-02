/** What ⌘K, ⌘P and ⇧⌘P count as a field in view. @covers CMD-01 */
import { afterEach, describe, expect, test } from 'bun:test';
import { fieldDrawn, fieldInView } from './fieldOnScreen';

describe('a key is judged by what was on screen when it was pressed', () => {
  const real = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const;
  afterEach(() => { [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = real; });

  test('not before the frame that drew the field, yes after it, no more once it is gone', () => {
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    globalThis.requestAnimationFrame = (run) => { frames.set(++id, run); return id; };
    globalThis.cancelAnimationFrame = (n) => { frames.delete(n); };
    const frame = (now: number) => { const [n, run] = [...frames][0]; frames.delete(n); run(now); };

    const gone = fieldDrawn();
    frame(100);
    expect(fieldInView(110)).toBe(false);
    frame(116);
    expect(fieldInView(110)).toBe(false);
    expect(fieldInView(120)).toBe(true);
    gone();
    expect(fieldInView(130)).toBe(false);
  });
});
