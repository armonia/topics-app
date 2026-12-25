/**
 * A question is understandable by itself and always drawn.
 *
 * @covers ASK-14
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toolNameLabel } from './toolGrouping';

const ROOT = join(import.meta.dir, '../../../..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('ASK-14 a readable question', () => {
  test('the tool description asks for a self-contained question', () => {
    expect(read('server/mcp/tool-catalog.ts')).toMatch(/self-contained/i);
  });

  test('the deck entry is off while animations are paused', () => {
    const css = read('client/src/index.css');
    expect(css).toMatch(/\.anims-paused \.deck-enter\b/);
    expect(read('client/src/components/Chat/QuestionsDeck.tsx')).toContain('deck-enter');
  });

  test('the tool row never shows the raw tool name', () => {
    const tr = (key: string) => (key === 'chat.tool.name.AskUserQuestion' ? 'Domanda' : key);
    expect(toolNameLabel('AskUserQuestion', tr)).toBe('Domanda');
  });
});
