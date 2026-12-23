// @covers CHAT-USAB-10, CHAT-USAB-18, CHAT-USAB-11
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageMetaFooter } from './MessageMetaFooter';
import { toolNameLabel, formatToolCounts } from './toolGrouping';

describe('chat speaks one language', () => {
  test('tool names go through the catalogue', () => {
    const tr = (k: string) => ({ 'chat.tool.name.Shell': 'Comando', 'chat.tool.name.Read': 'Lettura' } as Record<string, string>)[k] ?? k;
    expect(toolNameLabel('Shell', tr)).toBe('Comando');
    expect(toolNameLabel('Grep', tr)).toBe('Grep');
    expect(formatToolCounts([{ name: 'Read', count: 2 }, { name: 'Shell', count: 1 }], tr)).toBe('Lettura ×2 · Comando');
  });

  test('the row of figures speaks quota, never dollars at list price', () => {
    const turn = { variant: 'inline' as const, latencyMs: 252_000, promptTokens: 48_210, cacheReadTokens: 40_100, cacheCreationTokens: 0, cacheCreation1hTokens: 0, completionTokens: 3_120, costCents: 41, model: 'claude-sonnet-4-5' };
    const draw = (extra: object) => renderToStaticMarkup(createElement(MessageMetaFooter, { ...turn, ...extra }));
    const plan = draw({ provider: 'topics', quotaPct: 0.31 });
    expect(plan).toContain('4m 12s');
    expect(plan).toContain('≈0,31% sett.');
    expect(plan).not.toContain('$');
    expect(plan).not.toContain('·');
    // The turn duration says what it measures, so it cannot be read as the tools' sum.
    expect(plan).toContain('title="Durata del turno: dalla richiesta all&#x27;ultima uscita"');
    // No history: tokens. A metered API key: the real spend.
    expect(draw({ provider: 'topics' })).toContain('51 k token');
    expect(draw({ provider: 'topics' })).not.toContain('$');
    expect(draw({ provider: 'claude', quotaPct: 0.31 })).toMatch(/0,41\s\$/);
  });
});
