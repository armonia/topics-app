/**
 * How fresh the numbers of a view are, said ONE way everywhere: a dot and
 * «aggiornato ora» / «aggiornato 3m fa». The exact time is in the tooltip.
 *
 * Five views each had their own sentence for it («live · 03:17», «hub vivo ·
 * 0 s fa», «letta alle 03:17»), so the same fact had to be learned five times.
 *
 *  - no reading yet: it says it is reading, never an age;
 *  - `stale`: the source stopped answering, the numbers are its last ones. It
 *    is written, not only coloured;
 *  - stale with no reading at all: never read.
 *
 * The clock is the app's shared one, so a view does not carry its own timer.
 */
import clsx from 'clsx';
import { useActiveLocale, useT } from '../../hooks/useT';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { useSharedNow } from '../../state/useSharedNow';
import { formatRelative } from '../../state/workLongevity';

type FreshnessState = 'reading' | 'fresh' | 'stale';

export function DataFreshness({ at, stale = false, testId, hint, dot = true, className }: {
  /** When the numbers were read, epoch ms; null before the first reading. */
  at: number | null;
  stale?: boolean;
  testId: string;
  /** What the tooltip adds after the exact time. */
  hint?: string;
  /** Off inside a sentence that already has its own mark. */
  dot?: boolean;
  className?: string;
}) {
  const tr = useT();
  const now = useSharedNow();
  const locale = useActiveLocale();
  const state: FreshnessState = stale ? 'stale' : at === null ? 'reading' : 'fresh';
  const label = at === null ? '' : formatRelative(at, now, locale);
  const age = /\d/.test(label) ? tr('freshness.ago', { label }) : tr('freshness.now');
  const text = state === 'reading' ? tr('freshness.reading')
    : at === null ? tr('freshness.never')
      : state === 'stale' ? tr('freshness.stale', { text: age }) : age;
  const title = [at === null ? null : new Date(at).toLocaleString(locale === 'it' ? 'it-IT' : 'en-US'), hint].filter(Boolean).join(' · ');
  return (
    <span
      data-testid={testId}
      data-freshness={state}
      title={title || undefined}
      className={clsx('inline-flex items-center gap-1.5 whitespace-nowrap text-mini tabular-nums', stale ? WARNING_TEXT : 'text-app-text-secondary', className)}
    >
      {dot && <span aria-hidden="true" className={clsx('h-1.5 w-1.5 flex-none rounded-full', state === 'stale' ? 'bg-amber-500' : state === 'reading' ? 'bg-app-text-tertiary' : 'bg-emerald-500 dark:bg-emerald-400')} />}
      {text}
    </span>
  );
}
