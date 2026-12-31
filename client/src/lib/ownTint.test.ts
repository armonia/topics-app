/** @covers TOPIC-FOLDER-04 */
import { describe, expect, test } from 'bun:test';
import { hueOf } from './islandTint';
import { OWN_TINTS, ownTint } from './ownTint';

const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

describe('ownTint', () => {
  test('no colour of its own is near amber, red or blue', () => {
    for (const tint of OWN_TINTS) for (const state of ['#ffa726', '#cf2a21', '#0864e0']) expect(apart(hueOf(tint)!, hueOf(state)!)).toBeGreaterThanOrEqual(30);
  });

  // Written down: a change of the palette or of the sum would recolour the column of everybody.
  test('these ids have these colours, for good', () => {
    expect(['project:/w/shop', 'project:/w/site', '07a606b8-3964-4a70-9f0e-000000000001', '398e51c0-fc0d-4b1c-8d8e-000000000002'].map(ownTint)).toEqual(['#84cc16', '#84cc16', '#10b981', '#84cc16']);
  });

  test('the four are used alike', () => {
    const n = new Map<string, number>();
    for (let i = 0; i < 4000; i++) { const t = ownTint(`project:/work/${i.toString(36)}`); n.set(t, (n.get(t) ?? 0) + 1); }
    for (const tint of OWN_TINTS) expect(Math.abs((n.get(tint) ?? 0) - 1000)).toBeLessThan(150);
  });
});
