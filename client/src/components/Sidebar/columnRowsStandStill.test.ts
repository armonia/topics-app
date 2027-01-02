/**
 * The column gives its rows their values afresh at every event. Two things let a
 * row stay as it is: it compares what it says by value, and no handler is born
 * in the render. One arrow passed bare wakes that row at every event again.
 *
 * @covers FEEDCOST-11
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sameJsonValue } from '../../lib/sameJsonValue';
import { ProjectRowHead } from './ProjectRowHead';
import { TopicItem } from './TopicItem';

const tree = readFileSync(join(import.meta.dir, 'TopicTree.tsx'), 'utf8');

/** The attributes of the one place that draws a row, as written. */
function drawn(row: string): string {
  const from = tree.indexOf(`\n${' '.repeat(6)}<${row}\n`) + 1 || tree.indexOf(`\n${' '.repeat(8)}<${row}\n`) + 1;
  expect(from, `${row} is not drawn where this test looks`).toBeGreaterThan(0);
  const close = `\n${' '.repeat(tree.slice(from).search(/\S/))}/>`;
  return tree.slice(from, tree.indexOf(close, from));
}

describe('the rows of the column', () => {
  test('a chat and a project compare what they say by value', () => {
    for (const row of [TopicItem, ProjectRowHead]) expect((row as unknown as { compare: unknown }).compare).toBe(sameJsonValue);
    for (const row of ['TerminalSidebarItem', 'BrowserSidebarItem']) expect(tree).toMatch(new RegExp(`const ${row} = memo\\(function ${row}\\([\\s\\S]*?\\n\\}, sameJsonValue\\);`));
  });

  for (const row of ['TopicItem', 'TerminalSidebarItem', 'BrowserSidebarItem', 'ProjectRowHead']) {
    test(`${row} gets every handler from useStableHandlers`, () => {
      const handlers = [...drawn(row).matchAll(/\n\s+(on[A-Z]\w*)=\{(.*)/g)].map(([, name, value]) => [name, value] as const);
      expect(handlers.length).toBeGreaterThan(3);
      const bare = handlers.filter(([, value]) => !/^(keep\.keep\(|toggle\?\.onToggle \?\? noToggle\})/.test(value!)).map(([name]) => name);
      expect(bare).toEqual([]);
    });
  }
});
