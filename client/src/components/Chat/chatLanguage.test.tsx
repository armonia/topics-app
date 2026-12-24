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

  test('the meta bar labels every figure and caps the cost at two decimals', () => {
    const html = renderToStaticMarkup(createElement(MessageMetaFooter, {
      variant: 'inline', latencyMs: 252_000, promptTokens: 48_210, cacheReadTokens: 40_100, cacheCreationTokens: 0, cacheCreation1hTokens: 0, completionTokens: 3_120, costCents: 41, model: 'claude-sonnet-4-5',
    }));
    expect(html).toContain('4 min 12 s');
    // One unit (raw tokens), each figure named; the cache share is "of which", the cost is "in all".
    expect(html).toContain('48 k token letti (di cui 40 k da cache)');
    expect(html).toContain('3,1 k token prodotti');
    expect(html).toMatch(/0,41\s\$ in tutto \(di cui 0,06\s\$ cache\)/);
    expect(html).not.toMatch(/\d,\d{3,}\s\$/);
    // The turn duration says what it measures, so it cannot be read as the tools' sum.
    expect(html).toContain('title="Durata del turno: dalla richiesta all&#x27;ultima uscita"');
  });
});
