/** @covers TOPIC-FOLDER-04 */
import { describe, expect, test } from 'bun:test';
import { hueOf } from './islandTint';
import { OWN_TINTS, ownTints, type Tintable } from './ownTint';

const rows = (n: number, at = 'r'): Tintable[] => Array.from({ length: n }, (_, i) => ({ id: `${at}-${i}` }));
const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

describe('ownTints', () => {
  test('no colour of its own is near amber, red or blue', () => {
    for (const tint of OWN_TINTS) for (const state of ['#ffa726', '#cf2a21', '#0864e0']) expect(apart(hueOf(tint)!, hueOf(state)!)).toBeGreaterThanOrEqual(30);
  });

  test('from the id: the same whatever the order, while the box has a colour for each', () => {
    const four = rows(4);
    const tints = ownTints(four);
    expect(new Set(tints.values()).size).toBe(4);
    expect([...ownTints([...four].reverse())].sort()).toEqual([...tints].sort());
  });

  test('two side by side are never alike, nor one and what holds it, in any order', () => {
    for (let turn = 0; turn < 40; turn++) {
      const list = rows(12, `t${turn}`).map((r, i) => ({ ...r, ...(i % 5 === 3 ? { picked: '#10b981' } : {}), kids: rows(7, `k${turn}-${i}`) }));
      const shuffled = [...list.slice(turn % 12), ...list.slice(0, turn % 12)];
      const tints = ownTints(shuffled);
      const side = (of: readonly Tintable[]) => of.forEach((r, i) => { if (i > 0 && !(r.picked && of[i - 1]!.picked)) expect(tints.get(r.id)).not.toBe(tints.get(of[i - 1]!.id)); });
      side(shuffled);
      for (const row of shuffled) { side(row.kids); for (const kid of row.kids) expect(tints.get(kid.id)).not.toBe(tints.get(row.id)); }
    }
  });

  test('a picked colour is kept', () => {
    expect(ownTints([{ id: 'a', picked: '#f59e0b' }, { id: 'b' }]).get('a')).toBe('#f59e0b');
  });
});
