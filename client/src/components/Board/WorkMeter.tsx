import { ArrowRight, Check, Pause, X } from 'lucide-react';
import type { LiveAgentRow } from '../../../../shared/live-work';
import { useT } from '../../hooks/useT';
import { meterReading, meterStepMs, type MeterReading, type MeterWork } from '../../lib/meterReading';
import { meterText, meterWhy } from '../../lib/meterText';
import { ON_FILL_TEXT, ON_FILL_TEXT_SOFT } from '../../lib/selectionStyles';
import { STATUS_INK } from '../../lib/statusVisual';
import { useSharedNowSelect } from '../../state/useSharedNow';
import { ContextShare } from './ContextShare';
import { TaskCountdown } from './TaskCountdown';
import { fmtTok } from './format';

type PairProps = Pick<LiveAgentRow, 'startedAt' | 'estimate' | 'weight'> & { className?: string };

export type MeterSize = 'column' | 'card' | 'detail';

interface LineProps {
  work: MeterWork;
  size: MeterSize;
  /** On an attention fill the line takes the ink of the row: amber on amber says nothing. */
  onFill?: boolean;
  className?: string;
}

/**
 * TIME AGAINST ESTIMATE, one drawing in three sizes: a row of the
 * column, a card, the panel of a card. A line with a dot, never a bar that fills up: a
 * full bar reads as work done, and time spent is not that.
 *
 * Without `size` it is the older pair of words (time left, weight) the
 * sub-agents' rows and the bell still show.
 */
export function WorkMeter(props: PairProps | LineProps) {
  return 'size' in props ? <WorkLine {...props} /> : <WorkPair {...props} />;
}

const MIN = 60_000;

/**
 * The reading of one piece of work, alive only as long as its clock runs, and
 * then only when the picture changes: see `meterStepMs`.
 */
function useReading(work: MeterWork): { reading: MeterReading; heldMin: number | null } {
  const { clock, held } = work;
  const heldAt = held ? Date.parse(held.since) : null;
  const from = heldAt ?? (clock.since ? Date.parse(clock.since) : 0);
  const step = heldAt === null ? meterStepMs(clock) : MIN;
  // The steps count from the minute of the WORK, not of the wall: 28 turns to 29 when its 29th minute is over.
  const offset = heldAt === null ? Math.max(0, clock.bookedMs) % MIN : 0;
  const passed = useSharedNowSelect((now) => Math.floor((Math.max(0, now - from) + offset) / step) * step - offset, heldAt !== null || !!clock.since);
  return {
    reading: meterReading(work, from + Math.max(0, passed)),
    heldMin: heldAt === null ? null : Math.floor(Math.max(0, passed) / MIN),
  };
}

function WorkLine({ work, size, onFill = false, className = '' }: LineProps) {
  const tr = useT();
  const { reading, heldMin } = useReading(work);
  const { line, state } = reading;
  const text = meterText(tr, reading, heldMin);
  const attrs = {
    role: 'img',
    'aria-label': text.say,
    title: size === 'detail' ? undefined : `${text.say}. ${meterWhy(tr, work, reading)}`,
    'data-testid': 'work-line',
    'data-size': size,
    'data-state': state,
    'data-over': line && state !== 'done' && line.pastMin > 0 ? 'true' : undefined,
    'data-revised': line?.revised ? 'true' : undefined,
  } as const;
  // A row of the column has the time on its name's line (`WorkedMinutes`). The box is the row's own second line,
  // 12px with words or with this: a row that starts to work keeps its height and its name where it was.
  if (size === 'column') return line && <span {...attrs} className={`flex h-3 min-w-0 items-center ${onFill ? ON_FILL_TEXT : 'text-app-text-secondary'} ${className}`}><Rail line={line} state={state} size={size} onFill={onFill} /></span>;
  const detail = size === 'detail';
  const over = !!line && state !== 'done' && line.pastMin > 0;
  const tone = state === 'failed' ? STATUS_INK.danger : over ? STATUS_INK.wait : '';
  return (
    <div {...attrs} className={`@container w-full min-w-0 tabular-nums text-app-text-secondary ${detail ? 'text-compact' : 'text-compact leading-4 md:text-mini'} ${className}`}>
      <div className={`flex min-w-0 items-baseline gap-1.5 ${detail ? 'mb-2' : 'mb-1'}`}>
        <StateSign state={state} />
        <span className="shrink-0 whitespace-nowrap">
          <span data-testid="work-line-spent" className={`font-semibold text-app-text ${detail ? 'text-title' : ''}`}>{text.bare && line ? bareMinutes(reading.workedMin) : text.spent}</span>
          {line && <>
            {` ${tr('meter.of')} `}
            {line.revised && <span className="meter-first-figure">{text.bare ? line.firstMin : text.first}<ArrowRight size={10} className="mx-0.5 inline-block align-[-1px]" /></span>}
            {text.total}
          </>}
        </span>
        <span data-testid="work-line-note" className={`ml-auto min-w-0 truncate ${tone}`}>{text.note}</span>
      </div>
      {line && <Rail line={line} state={state} size={size} />}
      {detail && line && <Marks line={line} state={state} />}
      {detail && <p className="mt-2 text-mini text-app-text-tertiary">{meterWhy(tr, work, reading)}</p>}
    </div>
  );
}

const bareMinutes = (min: number) => (min < 1 ? '<1' : String(min));

function StateSign({ state }: { state: MeterReading['state'] }) {
  if (state === 'working') return null;
  const [Icon, ink] = state === 'done' ? [Check, STATUS_INK.ok] : state === 'failed' ? [X, STATUS_INK.danger] : [Pause, ''];
  return <Icon size={11} className={`shrink-0 self-center ${ink}`} />;
}

const SIZES: Record<MeterSize, { line: number; dot: number; mark: number }> = {
  column: { line: 2, dot: 6, mark: 8 },
  card: { line: 3, dot: 8, mark: 10 },
  detail: { line: 4, dot: 12, mark: 16 },
};

/**
 * The line itself. Everything on it is still: no transition and no animation,
 * a position moves by a fraction of a pixel when its minute comes. Its box has
 * a fixed height and is contained, so a step never asks the row for a layout.
 */
function Rail({ line, state, size, onFill = false }: { line: NonNullable<MeterReading['line']>; state: MeterReading['state']; size: MeterSize; onFill?: boolean }) {
  const s = SIZES[size];
  const amber = onFill ? 'bg-current' : 'bg-amber-500';
  const onTime = Math.min(line.now, line.first);
  const stripe = { height: s.line, marginTop: -s.line / 2 };
  const mark = (at: number) => ({ left: `${at}%`, height: s.mark, marginTop: -s.mark / 2, borderRadius: 1 });
  const hollow = state === 'still';
  const dot = state === 'failed' ? `bg-current ${onFill ? '' : STATUS_INK.danger}` : hollow ? 'border-current' : line.late ? amber : 'bg-current';
  return (
    <span aria-hidden="true" className="relative block w-full [contain:layout_style]" style={{ height: s.mark }}>
      <span className="absolute left-0 top-1/2 rounded-l-full bg-current opacity-25" style={{ ...stripe, width: `${line.mark}%` }} />
      {/* Past the estimate the road goes on, dotted. Finished work has no road left. */}
      {state !== 'done' && <span data-part="road" className="meter-road absolute right-0 top-1/2 opacity-35" style={{ ...stripe, left: `${line.mark}%` }} />}
      {/* A hollow dot shows the line through itself: the stretch ends at its edge. */}
      <span data-part="spent" className="absolute left-0 top-1/2 rounded-l-full bg-current" style={{ ...stripe, width: hollow && !line.late ? `max(0%, calc(${onTime}% - ${s.dot / 2}px))` : `${onTime}%` }} />
      {line.late && <span data-part="late" className={`absolute top-1/2 ${amber}`} style={{ ...stripe, left: `${line.first}%`, width: `${line.now - line.first}%` }} />}
      {line.revised && <span data-part="first" className="absolute top-1/2 -ml-0.5 w-1 border border-current" style={mark(line.first)} />}
      <span data-part="mark" className="absolute top-1/2 -ml-px w-0.5 bg-current" style={mark(line.mark)} />
      {state !== 'done' && <span data-part="now" className={`absolute top-1/2 rounded-full ${dot}`} style={{ left: `${line.now}%`, width: s.dot, height: s.dot, marginTop: -s.dot / 2, marginLeft: -s.dot / 2, borderWidth: hollow ? 1.5 : 0 }} />}
    </span>
  );
}

/** The names of the two marks under the panel's line, each under its own. */
function Marks({ line, state }: { line: NonNullable<MeterReading['line']>; state: MeterReading['state'] }) {
  const tr = useT();
  const time = (min: number) => meterText(tr, { state, workedMin: min, line }, null).spent;
  // The first ends at its mark, the second starts at its own: close marks never put one name over the other.
  return (
    <span aria-hidden="true" className="relative mt-1 block h-4 whitespace-nowrap text-mini text-app-text-tertiary">
      {line.revised && <span className="absolute top-0" style={{ right: `min(${100 - line.first}%, calc(100% - 5rem))` }}>{tr('meter.first', { time: time(line.firstMin) })}</span>}
      <span className="absolute top-0" style={{ left: `min(${line.mark}%, calc(100% - 5.5rem))` }}>{tr(line.revised ? 'meter.revised' : state === 'done' ? 'meter.planned' : 'meter.estimate', { time: time(line.againstMin) })}</span>
    </span>
  );
}

/** The cell of a table: the time worked against its estimate, the column's line under it. */
export function WorkCell({ work }: { work: MeterWork }) {
  const tr = useT();
  const { reading, heldMin } = useReading(work);
  const { line, state } = reading;
  const text = meterText(tr, reading, heldMin);
  return (
    <span role="img" aria-label={text.say} title={`${text.say}. ${meterWhy(tr, work, reading)}`} data-testid="work-cell" className="block min-w-0 text-mini leading-4 tabular-nums text-app-text-secondary">
      <span className="block truncate">{line ? `${text.bare ? bareMinutes(reading.workedMin) : text.spent} ${tr('meter.of')} ${text.total}` : text.spent}</span>
      {line && <Rail line={line} state={state} size="column" />}
    </span>
  );
}

/**
 * The time worked, alone, on the name's line of a row of the column. A slot of
 * its own width: from 9 to 10 minutes, or from 59 to an hour, the name keeps its
 * room. Only days are wider, and then the name gives way, never the figure.
 */
export function WorkedMinutes({ work, onFill = false }: { work: MeterWork; onFill?: boolean }) {
  const tr = useT();
  const { reading } = useReading(work);
  return (
    <span data-testid="row-work-time" className={`min-w-10 shrink-0 whitespace-nowrap text-right text-mini tabular-nums ${onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary'}`}>
      {meterText(tr, { ...reading, line: null }, null).spent}
    </span>
  );
}

/**
 * Countdown and weight of work in progress in words, for the surfaces that
 * have not moved to the line yet. The countdown exists only with an estimate
 * and the percent only with a context the provider measured; with neither, the
 * tokens spent so far, and with nothing at all, nothing.
 */
function WorkPair({ startedAt, estimate, weight, className = '' }: PairProps) {
  const measure = weight && weight.usedTokens != null && weight.windowTokens != null
    ? { usedTokens: weight.usedTokens, windowTokens: weight.windowTokens, estimated: weight.estimated }
    : null;
  const spent = weight && weight.billableTokens > 0 ? weight.billableTokens : 0;
  const countdown = estimate ? <TaskCountdown clock={{ bookedMs: 0, since: startedAt, plan: estimate }} /> : null;
  if (!countdown && !measure && !spent) return null;
  return (
    <span data-testid="work-meter" className={`inline-flex flex-shrink-0 items-center gap-2 text-mini ${className}`}>
      {countdown}
      {measure ? <ContextShare measure={measure} /> : spent > 0 && <span data-testid="work-meter-tokens" className="tabular-nums text-app-text-secondary">{fmtTok(spent)}</span>}
    </span>
  );
}
