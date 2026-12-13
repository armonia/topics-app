/**
 * A ROW'S MENU DOES NOT CLICK THE ROW.
 *
 * The right-click menu of a browser row is a portal rendered inside the row's
 * div, and React bubbles a portal's click to its React parent. So «Archivia»
 * on a closed browser row also ran the row's onClick, which reopens a closed
 * tab: the row the user had just archived came back open (10/12). Read on the
 * source: the row opens only for a click inside its own DOM.
 *
 * @covers CTXMENU-01
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = readFileSync(join(import.meta.dir, 'TopicTree.tsx'), 'utf8');

describe('the browser row and its portaled menu', () => {
  test('the row ignores clicks that come from outside its DOM, its menu included', () => {
    const row = src.slice(src.indexOf('function BrowserSidebarItem('));
    const handler = row.slice(row.indexOf('onClick={(e) => {'), row.indexOf('onOpenBrowser?.(bc.id);'));
    expect(handler).toContain('if (!e.currentTarget.contains(e.target as Node)) return;');
  });
});
