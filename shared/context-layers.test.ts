/**
 * @covers CTX-LAYERS-01
 */
import { describe, expect, test } from 'bun:test';
import { CONTEXT_LAYERS, layerOfSource, layerTotals } from './context-layers';

const source = (id: string, tokens = 1, over: { enabled?: boolean; countInBudget?: boolean } = {}) => ({ id, tokens, enabled: true, countInBudget: true, ...over });

describe('context layers', () => {
  test('every id the assembler emits has the layer Harness gives it', () => {
    const expected: Record<string, string> = {
      'template:project-awareness': 'base', 'project:awareness': 'base',
      'synthetic:goal': 'base', 'synthetic:goal-hint': 'base', 'synthetic:browser-instruction': 'base',
      'synthetic:project-markers': 'base', 'synthetic:topic-switch-directory': 'base',
      'synthetic:output-language': 'base', 'synthetic:plan-mode': 'base', 'synthetic:global-board-snapshot': 'base',
      'user:CLAUDE.md': 'rules', 'template:CLAUDE.md': 'rules', 'template:AGENTS.md': 'rules', 'template:.cursorrules': 'rules',
      'prompt:system': 'agent', 'synthetic:skills': 'tools',
      'memory:topic': 'memory', 'user:MEMORY.md': 'memory',
      'file:/tmp/notes.md': 'turn', 'pinned:messages': 'turn',
    };
    for (const [id, layer] of Object.entries(expected)) expect(`${id} ${layerOfSource({ id })}`).toBe(`${id} ${layer}`);
  });

  test('the totals leave out what is off or not counted, and keep every layer', () => {
    const totals = layerTotals([
      source('prompt:system', 40), source('memory:topic', 7), source('user:MEMORY.md', 3),
      source('user:CLAUDE.md', 900, { enabled: false }), source('file:/a', 5, { countInBudget: false }),
      source('synthetic:never-seen', 2),
    ]);
    expect(totals).toEqual({ base: 2, rules: 0, agent: 40, tools: 0, memory: 10, turn: 0 });
    expect(Object.keys(totals)).toEqual([...CONTEXT_LAYERS]);
  });
});
