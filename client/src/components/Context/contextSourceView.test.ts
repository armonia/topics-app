/**
 * @covers CTX-LAYERS-01
 */
import { describe, expect, test } from 'bun:test';
import SYSTEM_EN from '../../lib/i18n-system-en';
import SYSTEM_IT from '../../lib/i18n-system-it';
import { CONTEXT_LAYERS } from '../../../../shared/context-layers';
import { PERSONA_GROUPS } from '../System/harnessLayers';
import { canSwitch, sourceName, warningText } from './contextSourceView';

const say = (dict: Record<string, string>) => (key: string, vars: Record<string, string | number> = {}) =>
  Object.entries(vars).reduce((text, [k, v]) => text.replace(`{${k}}`, String(v)), dict[key] ?? key);

describe('context sources on screen', () => {
  test('a block of Topics is named in the reader’s language, a file keeps its path', () => {
    expect(sourceName({ id: 'pinned:messages', label: 'Pinned Messages (3)' }, say(SYSTEM_IT))).toBe('Messaggi appuntati (3)'); // allow-italian: the Italian copy is what is asserted
    expect(sourceName({ id: 'project:awareness', label: 'Project: demo' }, say(SYSTEM_EN))).toBe('Project: demo');
    expect(sourceName({ id: 'synthetic:goal', label: 'Obiettivo' }, say(SYSTEM_EN))).toBe('Goal'); // allow-italian: the server's label is what gets translated
    expect(sourceName({ id: 'user:CLAUDE.md', label: '~/.agents/AGENTS.md' }, say(SYSTEM_IT))).toBe('~/.agents/AGENTS.md');
  });

  test('a warning is said in the reader’s language, naming the block as its row does', () => {
    const analysis = {
      sources: [{ id: 'synthetic:reply-shape', label: 'Reply shape', category: 'synthetic' as const, layer: 'turn' as const, tokens: 12_000, enabled: true, editable: false, countInBudget: true }],
      totalTokens: 170_000, budgetLimit: 200_000, budgetPercent: 85,
    };
    const large = warningText({ type: 'large-source', detail: '"Reply shape" is very large (12000 tokens)' }, analysis, say(SYSTEM_IT), 'it');
    expect(large).toContain('Forma della risposta'); // allow-italian: the Italian copy is what is asserted
    expect(warningText({ type: 'budget', detail: 'Context usage is at 85% of budget' }, analysis, say(SYSTEM_IT), 'it')).toContain('85% del budget');
    expect(warningText({ type: 'other', detail: 'as written' }, analysis, say(SYSTEM_IT), 'it')).toBe('as written');
  });

  test('the layer names and hints exist in both languages', () => {
    for (const dict of [SYSTEM_IT, SYSTEM_EN]) {
      for (const id of CONTEXT_LAYERS) {
        expect(dict[`system.harness.${id}`]).toBeTruthy();
        expect(dict[`system.harness.chat.hint.${id}`]).toBeTruthy();
      }
    }
    const own = (d: Record<string, string>) => Object.keys(d).filter((k) => k.startsWith('system.harness.')).sort();
    expect(own(SYSTEM_IT)).toEqual(own(SYSTEM_EN));
    for (const g of PERSONA_GROUPS) expect(CONTEXT_LAYERS).toContain(g.id);
  });

  test('what could be switched off still can, and what is off can always come back', () => {
    const on = (id: string, category: 'memory' | 'prompt' | 'pinned' | 'template' | 'synthetic') => canSwitch({ id, category, enabled: true });
    expect(on('memory:topic', 'memory')).toBe(true);
    expect(on('user:MEMORY.md', 'memory')).toBe(true);
    expect(on('prompt:system', 'prompt')).toBe(true);
    expect(on('pinned:messages', 'pinned')).toBe(true);
    expect(on('project:awareness', 'template')).toBe(false);
    expect(canSwitch({ id: 'user:CLAUDE.md', category: 'template', enabled: false })).toBe(true);
  });
});
