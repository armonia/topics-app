/**
 * A revised estimate reads «before → now» with the progress against the new
 * figure, on the card's countdown and on the tab's work line alike.
 * @covers LAYOUT-USAB-01
 */
import { describe, expect, test } from 'bun:test';
import { countdownText } from './etaText';
import { workLine } from './workLine';
import { taskCountdown } from '../../../shared/task-countdown';
import it from './i18n-it';

const MIN = 60_000;
const tr = (key: string, vars?: Record<string, string | number>) =>
  Object.entries(vars ?? {}).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), (it as Record<string, string>)[key] ?? key);

describe('revised estimate', () => {
  test('the card shows 40 → 65 min and 28 of 65, never the bare word revised', () => {
    const text = countdownText(tr, { remainingMs: 37 * MIN, totalMs: 65 * MIN, departureMs: 40 * MIN, revisedAt: 0.5 }, 28 * MIN);
    expect(text).toBe('40 min → 1 h 5 · 28 min di 1 h 5');
    expect(text).not.toContain('rivista');
  });
  test('an estimate that holds keeps the plain countdown', () => {
    expect(countdownText(tr, { remainingMs: 12 * MIN, totalMs: 40 * MIN, departureMs: 40 * MIN, revisedAt: null }, 28 * MIN)).toBe('~12 min');
  });
  test('the tab work line says the same as the card', () => {
    const basis = { departureMs: 30 * MIN, historyMs: [30, 30, 30, 30, 30].map((m) => m * MIN) };
    const c = taskCountdown({ basis, elapsedMs: 35 * MIN })!;
    expect(c.revisedAt).not.toBeNull();
    const line = workLine(tr, { basis, elapsedMs: 35 * MIN });
    expect(line).toContain(countdownText(tr, c, 35 * MIN));
    expect(line).toContain('→');
    expect(line).toContain('35 min di');
  });
});
