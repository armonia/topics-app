/**
 * @covers KANBAN-WORK-CLOCK-01
 */
import { describe, expect, test } from 'bun:test';
import { runningLine, workLine } from './workLine';

const tr = (key: string, vars?: Record<string, string | number>) => `${key}${vars ? JSON.stringify(vars) : ''}`;
const MIN = 60_000;
const idle = { clock: { bookedMs: 5 * 60_000 }, now: 0 };
const weight = { usedTokens: 300_000, windowTokens: 1_000_000, estimated: false, billableTokens: 12_000, cacheReadTokens: 0, costCents: 0 };

describe('workLine', () => {
  test('nothing known, nothing said', () => {
    expect(workLine(tr, idle)).toBe('');
    expect(workLine(tr, { ...idle, weight: { ...weight, usedTokens: null, windowTokens: null, billableTokens: 0 } })).toBe('');
  });
  test('countdown only with an estimate: re-estimated once, then past it', () => {
    const plan = { firstMs: 40 * MIN, reviseAtMs: 30 * MIN, revisedMs: 65 * MIN };
    const line = (minutes: number) => workLine(tr, { clock: { bookedMs: 0, since: new Date(0).toISOString(), plan }, now: minutes * MIN });
    expect(line(10)).toBe('board.countdown.left{"time":"eta.min{\\"n\\":30}"}');
    expect(line(35)).toBe('board.countdown.leftRevised{"time":"eta.min{\\"n\\":30}"}');
    expect(line(83)).toBe('board.countdown.over{"time":"eta.min{\\"n\\":18}"}');
  });
  test('context needs the provider measure, tokens only what was spent', () => {
    const line = workLine(tr, { ...idle, weight });
    expect(line).toContain('workLine.context{"approx":"","pct":30');
    expect(line).toContain('workLine.tokens');
    const spentOnly = workLine(tr, { ...idle, weight: { ...weight, usedTokens: null, windowTokens: null } });
    expect(spentOnly).not.toContain('workLine.context');
    expect(spentOnly).toContain('workLine.tokens');
  });
  test('an estimated window is marked', () => {
    expect(workLine(tr, { ...idle, weight: { ...weight, estimated: true } })).toContain('"approx":"≈ "');
  });
});

describe('runningLine', () => {
  test('the first to finish and how many are past their estimate; nothing when no card has an estimate', () => {
    expect(runningLine(tr, { count: 3, nearestLeftMs: 7 * MIN, over: 1 })).toBe('board.countdown.left{"time":"eta.min{\\"n\\":7}"} · workLine.over{"n":1}');
    expect(runningLine(tr, { count: 2, nearestLeftMs: null, over: 0 })).toBe('');
  });
});
