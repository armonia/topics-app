/**
 * The usage panel says how many side calls were NOT measured.
 *
 * Providers without a usage (ACP; Codex and Muse before `--json`) leave a row
 * with no tokens: their calls are in the count and out of the tokens. Without
 * the words "not measured" the tokens read as the whole consumption.
 *
 * @covers USAGE-24
 */
import { describe, expect, test } from 'bun:test';
import IT from '../../lib/i18n-it';
import { interpolate } from '../../lib/i18n';
import { sideCallsLine } from './sideCallsLine';

const tr = (key: string, vars?: Record<string, string | number>) => interpolate((IT as Record<string, string>)[key] ?? key, vars);
const base = { calls: 0, unmeasured: 0, unpriced: 0, failed: 0, costUsd: 0, byPurpose: [] };

const spent = (tokens: number) => [{ purpose: 'chat-name', calls: 1, unmeasured: 0, costUsd: 1, tokens }];

describe('sideCallsLine', () => {
  test('N calls, M not measured, then the tokens of every purpose', () => {
    expect(sideCallsLine({ ...base, calls: 12, unmeasured: 3, byPurpose: [...spent(9_000), ...spent(3_000)] }, 'it', tr))
      .toBe('Chiamate di servizio fuori dalle chat: 12 chiamate, 3 non misurate, 12 k token');
  });

  test('no count and no tokens of zero', () => {
    expect(sideCallsLine({ ...base, calls: 4 }, 'it', tr)).toBe('Chiamate di servizio fuori dalle chat: 4 chiamate');
  });

  test('failed calls are named too; a missing price takes nothing off the tokens', () => {
    expect(sideCallsLine({ ...base, calls: 5, unpriced: 2, failed: 2, byPurpose: spent(950) }, 'it', tr))
      .toBe('Chiamate di servizio fuori dalle chat: 5 chiamate, 2 fallite, 950 token');
  });
});
