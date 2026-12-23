/**
 * The hottest quota, in the tail of «Account e quote», names its provider.
 *
 * @covers HUBBR-10
 */
import { describe, expect, test } from 'bun:test';
import { highestQuota } from './hotQuota';
import IT from '../../lib/i18n-it';

const tr = (key: string, vars?: Record<string, string | number>) =>
  String((IT as Record<string, string>)[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? ''));

const pace = [
  { provider: 'codex', account: 'codex1', active: true, used: 100, fiveHour: { used: 10 } },
  { provider: 'claude', account: 'claude2', active: true, used: 9, fiveHour: { used: 3 } },
  { provider: 'claude', account: 'claude1', active: false, used: 100, fiveHour: { used: 100 } },
];

describe('highestQuota', () => {
  test('names the provider in the visible text and in the title', () => {
    const hot = highestQuota(pace, tr);
    expect(hot?.text).toBe('Codex 100%');
    expect(hot?.title).toContain('Codex codex1');
    expect(hot?.title).toContain('settimana');
    // The state of the provider in use stays readable; inactive rows stay out.
    expect(hot?.title).toContain('Claude claude2 9%');
    expect(hot?.title).not.toContain('claude1');
  });
  test('stays silent below the threshold', () => {
    expect(highestQuota([{ provider: 'claude', account: 'a', active: true, used: 9 }], tr)).toBeNull();
  });
});
