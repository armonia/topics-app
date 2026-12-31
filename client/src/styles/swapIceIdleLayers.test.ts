/**
 * A row, a tab and a card carry two frost elements each, mounted for good: with
 * no frost they must not be drawn, or every chat of the column adds two layers
 * as wide as itself to the tree the engine walks at every composite.
 *
 * @covers IDLE-07
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const CSS = readFileSync(join(import.meta.dir, '..', 'index.css'), 'utf8');
const FROST = readFileSync(join(import.meta.dir, '..', 'components', 'Shared', 'SwapIce.tsx'), 'utf8');

test('without frost the two elements are out of the drawing', () => {
  expect(CSS).toMatch(/:not\(\[data-swap-ice\]\) > :is\(\.swap-ice, \.swap-ice-glints\) \{ display: none; \}/);
});

test('the attribute that brings them back is the one the frost sets and takes away', () => {
  expect(FROST).toContain("host.dataset.swapIce = melting ? 'melting' : 'frozen';");
  expect(FROST).toContain("host.removeAttribute('data-swap-ice');");
});
