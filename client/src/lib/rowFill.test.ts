/**
 * A coloured row is read as easily as a plain one: every ink the row redefines
 * for itself is at least 4.5:1 on its ground, at rest and under the pointer, and
 * so are the state's pill and the counts' plate. The colours are read out of
 * `index.css`, where they live.
 *
 * @covers LAYOUT-47
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(import.meta.dir, '..', 'index.css'), 'utf8');
type Rgb = [number, number, number];

const hex = (h: string): Rgb => {
  const full = h.length === 4 ? [...h.slice(1)].map((c) => c + c).join('') : h.slice(1);
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
};
/** A colour of the sheet over a ground: `#rgb`, `#rrggbb` or `rgb(r g b / a)`. */
const over = (colour: string, ground: Rgb): Rgb => {
  if (colour.startsWith('#')) return hex(colour);
  const [r, g, b, a] = colour.match(/[\d.]+/g)!.map(Number) as [number, number, number, number];
  return [r, g, b].map((c, i) => c * a + ground[i]! * (1 - a)) as Rgb;
};
const light = (c: Rgb) => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

/** The variables a state sets on its row. */
function inks(state: string): Record<string, string> {
  const at = css.indexOf(`.row-card:has(> .row-end[data-fill="${state}"]), [data-tile-fill="${state}"] {`);
  expect(at, `the block of ${state}`).toBeGreaterThan(-1);
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  return Object.fromEntries(body.split(';').map((d) => d.split(':').map((x) => x.trim())).filter((d) => d.length === 2)) as Record<string, string>;
}

describe('the colour of a row', () => {
  test.each(['needs-you', 'unread', 'error'])('%s: every ink is at 4.5:1 or more', (state) => {
    const v = inks(state);
    for (const ground of [v['--fill']!, v['--fill-over']!].map(hex)) {
      for (const ink of ['--text', '--fill-soft']) expect(ratio(hex(v[ink]!), ground), `${ink} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(hex(v['--text']!), over(v['--fill-chip']!, ground)), 'a count on its plate').toBeGreaterThanOrEqual(4.5);
      expect(ratio(hex(v['--fill-soft']!), over(v['--fill-chip']!, ground)), 'a chip on its plate').toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio(hex(v['--pill-ink']!), hex(v['--pill']!)), 'the number in the pill').toBeGreaterThanOrEqual(4.5);
  });

  test('a chip with a ground of its own takes the row\'s plate: the dark theme\'s ground under a dark ink is a black bar', () => {
    const at = css.indexOf('.row-card:has(> .row-end[data-fill]), [data-tile-fill] {');
    expect(at).toBeGreaterThan(-1);
    const shared = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
    expect(shared).toContain('--bg-hover: var(--fill-chip);');
    const chip = readFileSync(join(import.meta.dir, '..', 'components', 'Sidebar', 'WorktreeChip.tsx'), 'utf8');
    // Its ground is the variable the row redefines: another one would leave the row's rule behind.
    expect(chip.match(/bg-[a-z-]+/g)).toEqual(['bg-app-hover']);
  });
});
