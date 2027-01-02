import type { ReactNode } from 'react';
import { ROW_TRAIL } from '../../lib/selectionStyles';
import { fillsRow, type RowState } from '../../lib/rowState';
import { cn } from '../../lib/utils';
import { useT } from '../../hooks/useT';
import { RelativeTime } from '../Shared/RelativeTime';
import { StateSign } from '../Shared/StateSign';
import type { WaitingWords } from '../Shared/useWaitingWords';
import { WaitSign } from './WaitSign';

/**
 * A NAME AND ITS STATE: the sign of the row's one state stands one step after
 * the last letter, on every kind of row, and after the dots of a name that is
 * cut. The name gives way, the sign never does.
 */
export function RowTitle({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn('row-title', className)}>{children}</span>;
}

/** The sign itself, alone where the name is a button of its own (a project, a folder). */
export function RowSign({ state, count, label, waits, onPress, testId, fell, atWork = 0, open, inside, going, led, standsBy, name, chat }: {
  state: RowState;
  /** How many rows a folded one speaks for. */
  count?: number;
  label?: string;
  /** What a chat with its turn closed waits for (`useWaitingWords`): said by the moving mark, the row being one line of words. */
  waits?: WaitingWords | null;
  onPress?: () => void;
  testId?: string;
  /** A failure that counts nothing: its shape alone, the word stands at the end of the row. */
  fell?: boolean;
  /** How many rows work here, itself and what it holds: said beside the moving mark, and after a louder state. */
  atWork?: number;
  /** Its rows are in sight and say it themselves: the mark is quieter. */
  open?: boolean;
  /** The rows under a parent with something for the person: said by its number whatever its own state, which keeps the colour of the row. */
  inside?: { n: number; state: RowState; words: string };
  /** It asks and goes on (`signOf`). */
  going?: boolean;
  /** It also waits for something that is not the person: the hourglass, after a louder sign. */
  standsBy?: boolean;
  /** Its sign already stands at the head of the row (`StateGlyph`): the number alone here. */
  led?: boolean;
  /** Whose row it is, and its chat: what the hourglass says (`WaitSign`). */
  name?: string;
  chat?: { id: string; sessionKey?: string };
}) {
  const tr = useT();
  const hourglass = (id?: string) => <WaitSign name={name} chat={chat} words={waits?.text} waits={waits} testId={id} />;
  if (fell && state === 'error') return <StateSign state="error" shape label={label} />;
  if (inside && inside.n > 0 && !fillsRow(state)) {
    const busy = state === 'working' ? Math.max(1, atWork) : atWork;
    return (
      <>
        <StateSign state={inside.state} count={inside.n} label={inside.words} going={going} sign onPress={onPress} testId="row-inside" />
        {state === 'waiting' && !led && <span className="sign-after">{hourglass(testId)}</span>}
        {busy > 0 && <span className="sign-after"><StateSign state="working" count={busy} figure quiet label={label ?? (busy > 1 ? tr('folders.working', { n: busy }) : undefined)} waits={waits} testId={testId} /></span>}
      </>
    );
  }
  if (state === 'working') return <StateSign state={state} count={atWork} figure label={label} waits={waits} testId={testId} />;
  const work = atWork > 0 && <StateSign state="working" count={atWork} figure quiet onFill={fillsRow(state) && !open} label={tr('folders.working', { n: atWork })} testId="row-working" />;
  if (state === 'still') return work && open !== undefined ? work : null;
  // What it waits for is quiet: its shape alone, and who works for it beside.
  if (state === 'waiting') return <>{!led && hourglass(testId)}{work && <span className={led ? 'sign-lead' : 'sign-after'}>{work}</span>}</>;
  return (
    <>
      <StateSign state={state} count={count} label={label} going={going} sign={!led} alone={!!inside && inside.n === 0} onPress={onPress} testId={testId} />
      {/* It never leaves: the pills give way to it, and only then the name. */}
      {work ? <span className="sign-after">{work}</span> : standsBy && <span className="sign-after">{hourglass('row-stands-by')}</span>}
    </>
  );
}

/**
 * THE END OF A ROW, the same on every one: the time of its state, flush right.
 *
 * It also DECLARES THE ROW'S COLOUR: `data-fill` on this element paints the row
 * that holds it (index.css), so every kind of row takes it by drawing its end.
 *
 * THE NAME WINS over the time: where both do not fit, the time leaves whole (index.css).
 *
 * At work since, waiting for you since, finished since; a quiet row says the
 * last time something happened.
 */
export function RowEnd({ state, since, last, time, word, plain }: {
  state: RowState;
  /** When the state began, in ms. */
  since?: number | null;
  /** The last activity: what a quiet row says. */
  last?: number | string | null;
  /** In place of the time: a clock with its own rule (the minutes worked on a card). */
  time?: ReactNode;
  /** A failure's own word in place of the time, where the row has no second line to say it. */
  word?: string;
  /** The sign speaks for rows drawn below (an open project): it keeps its colour, the row stays plain. */
  plain?: boolean;
}) {
  const tr = useT();
  // «1 d» on a quiet row is a day of silence: the same figure on one that works or waits says it is a duration.
  const lasts = (state === 'working' || state === 'waiting') && !!since;
  return (
    <div className={`${ROW_TRAIL} row-end tabular-nums`} data-testid="row-end" data-row-state={state} data-fill={!plain && fillsRow(state) ? state : undefined}>
      {state === 'error' && word
        ? <span className="row-end-word">{word}</span>
        : <span className="row-end-time">{time ?? <RelativeTime at={(state !== 'still' && since) || last} suffix={lasts ? tr('rowState.for') : undefined} />}</span>}
    </div>
  );
}
