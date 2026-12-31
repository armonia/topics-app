// @covers CHAT-USAB-10, CHAT-USAB-18, CHAT-USAB-11
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { adoptQuotaRate } from '../../state/quotaRate';
import { onClaudePlan } from '../../../../shared/provider-labels';
import FEATURE_NAMES_IT from '../../lib/i18n-features-names-it';
import { MessageMetaFooter } from './MessageMetaFooter';
import { whyKey } from './metaDetail';
import { ToolCallRow } from './ToolCallRow';
import { TurnHeaderContext } from './turnHeaderContext';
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
    expect(plan).toContain('4 min 12 s');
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

  test('the reason for tokens is true: a GPT turn has no missing history, its maker has no quota measure', () => {
    expect(whyKey('tokens', 'topics', 'claude-opus-5-5')).toBe('chat.meta.why.tokens');
    expect(whyKey('tokens', 'codex', 'gpt-6.2-sol')).toBe('chat.meta.why.tokensOther');
    expect(whyKey('tokens', 'direct-openrouter', 'claude-opus-5-5')).toBe('chat.meta.why.tokensOther');
    expect(whyKey('quota', 'topics', 'claude-opus-5-5')).toBe('chat.meta.why.quota');
  });

  test('the feature map speaks of quota, not of spending', () => {
    for (const key of ['g:co.cost', 'co.budget'] as const) expect(FEATURE_NAMES_IT[key]!.join(' ')).toMatch(/quota/i);
    expect([...FEATURE_NAMES_IT['g:co.cost']!, ...FEATURE_NAMES_IT['co.budget']!].join(' ')).not.toMatch(/spesa/i);
  });

  test('an action is a share of a Claude week only where a Claude plan paid for it', () => {
    adoptQuotaRate(0.05);
    try {
      const toolCall = { id: 't1', name: 'Bash', args: { command: 'ls' }, status: 'success' as const, result: 'ok', costCents: 400, tokens: 12_000 };
      const draw = (provider: string, model: string, extra: object = {}) => renderToStaticMarkup(createElement(TurnHeaderContext.Provider,
        { value: { onPlan: onClaudePlan(provider, model), ...extra }, children: createElement(ToolCallRow, { toolCall }) }));
      expect(draw('topics', 'claude-opus-5-5')).toContain('≈0,20% sett.');
      // Another maker, or a Claude model on somebody else's bill: the tokens, never a share nor dollars.
      for (const html of [draw('codex', 'gpt-6.2-sol'), draw('direct-openrouter', 'claude-opus-5-5')]) {
        expect(html).toContain('12 k token');
        expect(html).not.toContain('sett.');
        expect(html).not.toContain('$');
      }
    } finally { adoptQuotaRate(null); }
  });
});
