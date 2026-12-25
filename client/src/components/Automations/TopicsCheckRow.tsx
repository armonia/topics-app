/**
 * The «Verifica di Topics» row: the three voices of the server's self-check allow-italian: the quoted UI label is the subject
 * round, each with what was measured and its most likely cause. Read by
 * `useTopicsCheck`.
 */
import { useState } from 'react';
import { ChevronRight, HeartPulse } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { DANGER_TEXT, SUCCESS_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import type { TopicsCheck } from './useTopicsCheck';

export function TopicsCheckRow({ check }: { check: TopicsCheck }) {
  const tr = useT();
  const { voices, round, daily, cures, red, state } = check;
  const [open, setOpen] = useState(false);
  const label = state === 'waiting' ? tr('auto.check.waiting') : state === 'stale' ? tr('auto.check.stale', { n: round.ageMin ?? 0 }) : red > 0 ? tr('auto.check.red', { n: red }) : tr('auto.check.green');
  // Red is for a check that failed: before the first round nothing has.
  const tone = state === 'green' ? SUCCESS_TEXT : state === 'waiting' ? 'text-app-text-muted' : state === 'stale' ? WARNING_TEXT : DANGER_TEXT;
  const dailyState = !daily ? null : daily.old ? 'old' : daily.color === 'unread' ? 'unread' : daily.color;
  const dailyText = !daily ? '' : daily.color === 'unread'
    ? [tr(`auto.check.daily.${daily.reason ?? 'reading'}`), daily.reason === 'unreachable' ? daily.line : ''].filter(Boolean).join(': ')
    : daily.line || tr(`auto.check.daily.${daily.color}`);
  return (
    <div data-testid="topics-check" data-state={state}>
      <h2 className="m-0 mb-1 mt-6 flex flex-wrap items-center gap-2 text-body font-semibold text-app-text">
        <HeartPulse size={15} className="text-app-text-secondary" aria-hidden="true" />{tr('auto.check.title')}
        <span className={`text-mini font-normal ${tone}`} data-testid="topics-check-state">
          {label}
        </span>
        <span className="ml-auto truncate text-mini font-normal text-app-text-muted @max-2xl:hidden">{tr('auto.check.note')}</span>
      </h2>
      <button
        type="button"
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-compact text-app-text-secondary hover:bg-app-hover"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-testid="topics-check-toggle"
      >
        <ChevronRight size={12} className={`flex-none ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
        <span className="block min-w-0 first-letter:uppercase">{voices.map((v) => v.detail).join(' · ')}</span>
      </button>
      {daily && (
        <p className={`px-2 pl-6 text-compact ${dailyState === 'red' ? DANGER_TEXT : dailyState === 'green' ? SUCCESS_TEXT : 'text-app-text-tertiary'}`} data-testid="topics-check-daily" data-state={dailyState}>
          {tr('auto.check.daily.day', { day: daily.day })}{daily.old ? ` (${tr('auto.check.daily.old')})` : ''}: {dailyText}
          {daily.cardNote && ` · ${tr(daily.cardNote === 'capped' ? 'auto.check.daily.capped' : 'auto.check.daily.cardFailed')}`}
        </p>
      )}
      {(cures.capped.length > 0 || cures.investigated.length > 0) && (
        <p className="px-2 pl-6 text-compact text-app-text-tertiary" data-testid="topics-check-cures">
          {[cures.capped.length > 0 && tr('auto.check.capped', { n: cures.capped.length }), cures.investigated.length > 0 && tr('auto.check.investigated', { n: cures.investigated.length })].filter(Boolean).join(' · ')}
        </p>
      )}
      {cures.notes.map((line) => (
        <p key={line} className="px-2 pl-6 text-compact text-app-text-tertiary" data-testid="topics-check-cure-note">{line}</p>
      ))}
      {open && (
        <ul className="mt-1 space-y-1 px-2 pl-6 text-compact" data-testid="topics-check-voices">
          {voices.map((v) => (
            <li key={v.id} data-testid="topics-check-voice" data-id={v.id} data-red={v.red}>
              <span className={v.red ? DANGER_TEXT : SUCCESS_TEXT}>{tr(`auto.check.${v.id}`)}</span>
              {': '}{v.detail}
              {v.cause && <span className="block text-app-text-tertiary">{v.cause}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
