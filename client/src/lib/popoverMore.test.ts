/**
 * The fade of a menu that goes on below its edge lives on scroll timelines
 * alone: an engine without them would run the same animation on the clock, a
 * flash of a second at every opening.
 *
 * Read on the SOURCE: no browser of the suite lacks scroll timelines.
 *
 * @covers MENU-05
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(import.meta.dir, '../index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const GUARD = '@supports (animation-timeline: scroll()) {';

/** The stylesheet cut in two: inside the guard, and all the rest. */
function split(source: string): { guarded: string; rest: string } {
  let guarded = '';
  let rest = source;
  for (let at = rest.indexOf(GUARD); at >= 0; at = rest.indexOf(GUARD)) {
    let end = at + GUARD.length;
    for (let depth = 1; depth > 0 && end < rest.length; end++) depth += rest[end] === '{' ? 1 : rest[end] === '}' ? -1 : 0;
    guarded += rest.slice(at, end);
    rest = rest.slice(0, at) + rest.slice(end);
  }
  return { guarded, rest };
}

test('the fade of a menu exists only where the scroll can drive it', () => {
  const { guarded, rest } = split(css);
  expect(guarded).toContain('.popover-more::after');
  expect(guarded).toContain('animation: popover-more-cover');
  expect(guarded).toContain('animation: popover-more-mask');
  expect(rest).not.toContain('.popover-more');
  expect(rest).not.toMatch(/animation(-name)?:[^;]*popover-more/);
  expect(rest).not.toContain('animation-timeline');
});
