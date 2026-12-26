/**
 * What the line says at every moment of a piece of work, read from its markup
 * (no DOM in this project: `renderToStaticMarkup`, like `TopicsLoadDot.test.tsx`).
 *
 * @covers KANBAN-WORK-METER-01, KANBAN-WORK-METER-02, KANBAN-WORK-METER-03
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MeterWork } from '../../lib/meterReading';
import IT from '../../lib/i18n-it';
import EN from '../../lib/i18n-en';
import { meterReading } from '../../lib/meterReading';
import { meterSentence, meterText, meterWhy, runningSentence } from '../../lib/meterText';
import { ContextShare } from './ContextShare';
import { WorkMeter } from './WorkMeter';
import type { BoardTask } from '../../lib/board';
import { __resetBoardTasks, setBoardTasks } from '../../lib/boardTasksStore';
import { TopicSubline } from '../Shared/SessionActivity';
import { TopicCardRows } from '../Sidebar/TopicCardsNest';

const MIN = 60_000;
const plan = { firstMs: 40 * MIN, reviseAtMs: 30 * MIN, revisedMs: 65 * MIN };
const tr = (key: string, vars: Record<string, string | number> = {}) =>
  Object.entries(vars).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), (IT as Record<string, string>)[key] ?? `MISSING ${key}`);
const worked = (min: number, more: Partial<MeterWork> = {}): MeterWork => ({ clock: { bookedMs: min * MIN, plan }, state: 'working', ...more });
const say = (w: MeterWork, heldMin: number | null = null) => meterText(tr, meterReading(w, 0), heldMin).say;

describe('the words', () => {
  test.each([
    [worked(0), '<1 min di 40 min, ancora ~40 min'],
    [worked(28), '28 min di 40 min, ancora ~12 min'],
    [worked(31), '31 min di 65 min, prima erano 40 min, ancora ~34 min'],
    [worked(83), '83 min di 65 min, prima erano 40 min, 18 min oltre'],
    [worked(27, { state: 'done' }), '27 min di 40 min, 13 min in meno'],
    [worked(71, { state: 'done' }), '71 min di 40 min, 31 min in più'],
    [worked(18, { state: 'failed' }), '18 min di 40 min, fallito'],
    // The minute the estimate is reached: a figure under one is exact, no «about» in front of it.
    [worked(65), '65 min di 65 min, prima erano 40 min, ancora <1 min'],
    [worked(14, { clock: { bookedMs: 14 * MIN } }), '14 min, senza stima'],
    // Past a hundred minutes the hours come out, on every figure of the measure.
    [worked(112), '1 h 52 di 1 h 05, prima erano 40 min, 47 min oltre'],
  ])('%#', (work, words) => expect(say(work)).toBe(words));

  test('a wait says since when, and what for', () => {
    const work = worked(18, { state: 'still', held: { since: '2026-12-24T10:00:00Z', reason: 'question' } });
    expect(say(work, 12)).toBe('18 min di 40 min, fermo da 12 min');
    expect(meterWhy(tr, work, meterReading(work, 0))).toBe('Fermo su una domanda. Il tempo di lavoro non corre. 7 lavori simili su 10 finiscono entro 40 min.');
  });

  test('without an estimate it says so, and guesses no reason', () => {
    const plain = worked(14, { clock: { bookedMs: 14 * MIN } });
    expect(meterWhy(tr, plain, meterReading(plain, 0))).toBe('Questo lavoro è partito senza una stima.');
  });

  test('a failure has the same word as the chip of the board, in both languages', () => {
    for (const words of [IT, EN] as Array<Record<string, string>>) expect(words['meter.failed']).toBe(words['board.dispatch.failed']);
  });

  test('a revision says when and why, and claims no share it does not have', () => {
    const revised = worked(31);
    expect(meterWhy(tr, revised, meterReading(revised, 0))).toContain('A 30 min era ancora al lavoro: 8 lavori simili su 10');
    const doubled = worked(31, { clock: { bookedMs: 31 * MIN, plan: { ...plan, revisedMs: 60 * MIN } } });
    expect(meterWhy(tr, doubled, meterReading(doubled, 0))).not.toContain('su 10');
  });
});

describe('the places with only text', () => {
  test('a tab and the tray get the sentence of the line', () => {
    expect(meterSentence(tr, worked(31), 0)).toBe(say(worked(31)));
    const held = worked(18, { state: 'still', held: { since: new Date(0).toISOString(), reason: 'load' } });
    expect(meterSentence(tr, held, 12 * MIN)).toBe('18 min di 40 min, fermo da 12 min');
  });

  test('a board says when the first is done and how many are over, and nothing it does not know', () => {
    expect(runningSentence(tr, { count: 3, nearestLeftMs: 7 * MIN, over: 1 })).toBe('la prima fra ~7 min · 1 oltre la stima');
    expect(runningSentence(tr, { count: 2, nearestLeftMs: null, over: 0 })).toBe('');
  });
});

describe('the drawing', () => {
  const html = (work: MeterWork, size: 'row' | 'card' | 'detail' = 'card') => renderToStaticMarkup(<WorkMeter size={size} work={work} />);

  test('without an estimate there is no line, only the time', () => {
    const out = html(worked(14, { clock: { bookedMs: 14 * MIN } }));
    expect(out).toContain('data-testid="work-line-spent"');
    expect(out).not.toContain('data-part=');
  });

  test('amber is the stretch past the first estimate, and only that', () => {
    expect(html(worked(39))).not.toContain('data-part="late"');
    expect(html(worked(39))).toContain('data-part="first"');
    expect(html(worked(52))).toContain('data-part="late"');
    expect(html(worked(52))).not.toContain('data-over');
    expect(html(worked(83))).toContain('data-over="true"');
  });

  test('finished work has no dot and no road left', () => {
    const out = html(worked(27, { state: 'done' }));
    expect(out).not.toContain('data-part="now"');
    expect(out).not.toContain('data-part="road"');
  });

  test('failed work has a red dot, whatever the estimate says', () => {
    const dot = (work: MeterWork) => html(work).match(/data-part="now" class="([^"]*)"/)?.[1] ?? '';
    expect(dot(worked(18, { state: 'failed' }))).toContain('text-red-');
    expect(dot(worked(52, { state: 'failed' }))).toContain('text-red-');
    expect(dot(worked(52))).not.toContain('text-red-');
  });

  test('taken up again, the line shows a cut for each stop and the time does not start over', () => {
    const out = html(worked(20, { cuts: [5 * MIN, 12 * MIN] }));
    expect(out.match(/data-part="resumed"/g)).toHaveLength(2);
    expect(out).toContain('>20</span>');
    expect(html(worked(20))).not.toContain('data-part="resumed"');
  });

  test('a row says the time worked and of how much; without an estimate only the time', () => {
    const text = (work: MeterWork) => html(work, 'row').replace(/<[^>]*>/g, '');
    expect(text(worked(4))).toBe('4 di 40 min');
    expect(text(worked(4, { clock: { bookedMs: 4 * MIN } }))).toBe('4 min');
  });

  test('the context shows itself only when it asks for attention', () => {
    const share = (usedTokens: number) => renderToStaticMarkup(<ContextShare measure={{ usedTokens, windowTokens: 1_000_000, estimated: false }} />);
    expect(share(300_000)).toBe('');
    expect(share(700_000)).toContain('70%');
  });

  test('nothing on it moves by itself', () => {
    expect(html(worked(52), 'detail')).not.toMatch(/animate-|transition/);
  });
});

describe('a row of the column', () => {
  const row = (card: Record<string, unknown>) => {
    setBoardTasks([{ id: 'c1', assignedTopicId: 'chat', status: 'in_progress', agentMs: 28 * MIN, ...card } as unknown as BoardTask]);
    try { return renderToStaticMarkup(<TopicSubline topicId="chat" />); } finally { __resetBoardTasks(); }
  };

  test('the chat of a card at work draws its line, on time or late', () => {
    expect(row({ estimate: plan })).toContain('data-size="column"');
    expect(row({ estimate: plan, agentMs: 90 * MIN })).toContain('data-over="true"');
  });

  test('the chat a card failed in keeps its line, with the red dot', () => {
    const failed = { status: 'todo', dispatchState: 'failed', assignedTopicId: null, topicId: 'chat', estimate: plan };
    expect(row(failed)).toContain('data-state="failed"');
    expect(row(failed)).toMatch(/data-part="now" class="[^"]*text-red-/);
    // Sent back to work, or closed by hand: not a failure to show any more.
    expect(row({ ...failed, dispatchState: 'queued' })).not.toContain('work-line');
    expect(row({ ...failed, status: 'done' })).not.toContain('work-line');
  });

  test('a card that waits says what for, in words, in place of the line', () => {
    const held = { since: new Date(Date.now() - 12 * MIN - 5_000).toISOString(), reason: 'question' };
    for (const estimate of [plan, undefined]) {
      const out = row({ estimate, workHeld: held });
      expect(out).toContain('Fermo su una domanda da 12 min');
      expect(out).not.toContain('work-line');
    }
    // Between two turns nothing says why: the line stays, with its hollow dot.
    expect(row({ estimate: plan })).toContain('data-state="still"');
  });

  test('a card nested under its chat says what it waits for in place of the line, and keeps its time', () => {
    const nested = (card: Record<string, unknown>) => renderToStaticMarkup(
      <TopicCardRows depth={1} topicId="chat" cards={[{ id: 'c1', text: 'a card', status: 'in_progress', dispatchState: 'working', agentMs: 28 * MIN, estimate: plan, ...card } as unknown as BoardTask]} />,
    );
    for (const [reason, words] of [['question', 'Ferma: domanda'], ['permission', 'Ferma: permesso'], ['load', 'Ferma: carico']]) {
      const out = nested({ workHeld: { since: new Date().toISOString(), reason } });
      expect(out).toContain(`>${words}</span>`);
      expect(out).toContain('28 min');
      expect(out).not.toContain('work-line');
    }
    expect(nested({})).toContain('work-line');
    expect(nested({})).not.toContain('card-held');
  });

  test('a card handed over is over: its row has no line', () => {
    expect(row({ estimate: plan, dispatchState: 'delivered' })).not.toContain('work-line');
  });

  test('no estimate, or a card no longer at work: no line', () => {
    expect(row({})).not.toContain('work-line');
    expect(row({ estimate: plan, status: 'review' })).not.toContain('work-line');
  });

  test('on an attention fill nothing keeps a colour of its own', () => {
    const late: MeterWork = { clock: { bookedMs: 90 * MIN, plan }, state: 'failed' };
    const out = renderToStaticMarkup(<WorkMeter size="column" work={late} onFill />);
    expect(out).not.toMatch(/amber|red-/);
  });
});
