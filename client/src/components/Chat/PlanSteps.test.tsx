/**
 * A real plan (forty-one steps of a sentence each) stays readable in the panel:
 * the first render is the default, which is what is under test.
 *
 * @covers CHAT-WORK-01, CTX-GOAL-03
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlanSteps, type PlanRow } from './PlanSteps';

const plan = (total: number, done: number): PlanRow[] => Array.from({ length: total }, (_, i) => ({
  content: `step ${i}.`, status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending', ...(i === done ? { activeForm: 'doing it.' } : {}),
}));
const html = (rows: PlanRow[]) => renderToStaticMarkup(<PlanSteps rows={rows} />);

describe('the steps of a plan', () => {
  test('the done ones and the far ones are a count, the one at work is whole, five follow', () => {
    const out = html(plan(41, 11));
    expect(out.match(/<p /g)).toHaveLength(6);
    expect(out).toContain('doing it.');
    expect(out).not.toContain('step 10.');
    expect(out).toContain('step 16.');
    expect(out).not.toContain('step 17.');
    expect(out).toContain('11 ');
    expect(out).toContain('24 ');
  });
  test('a short plan has nothing folded but what is done', () => {
    expect(html(plan(4, 1))).not.toContain('chat-work-rest');
    expect(html([])).toBe('');
  });
});
