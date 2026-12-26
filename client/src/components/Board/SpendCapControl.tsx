/**
 * WHAT THE AGENTS HAVE SPENT, and the two caps that are born OFF.
 *
 * TWO THINGS IN ONE PANEL, and the order is not decoration. First the
 * CONSUMPTION, as a share of an account's week, which is always visible and depends on no setting: it is the number
 * that was missing (the board is about 38% of the bill and appeared in no
 * counter). Then the caps, which stay empty until a person writes a figure.
 *
 * NO SUGGESTED VALUE. The two boxes are born empty and empty means unlimited: a
 * pre-filled cap is a cap nobody chose, and whoever accepts it out of inertia
 * discovers it only when it stops a card. For the same reason there is no alarm
 * pill here when there is no cap: you cannot be close to a limit that does not
 * exist.
 *
 * THE UNPRICED SHARE sits next to the number and not in a tooltip. A model with
 * no price list produces consumption nobody can translate into a share: if that
 * slice stayed invisible, the total (and the cap resting on it) would make
 * itself look complete while it is not.
 *
 * THE UNIT FOLLOWS HOW THE MACHINE PAYS (`capUnit`), which the server reads from
 * the engines' logins: a share of the week on a plan, dollars where the work is
 * billed per use. On a plan with no quota history there is no unit yet, and a cap
 * already set keeps braking: its box says it is on and lets a person take it off.
 * Dollars are not the way out there, they are nobody's bill.
 *
 * Like `GlobalCapControl`: propless, one single writer (`saveSpendCaps`), one
 * shared module store. Two copies of the same number on two surfaces are how one
 * window shows a cap the other has already changed.
 */
import { useState } from 'react';
import { Button } from '../../ui/primitives/Button';
import { useLocale, useT } from '../../hooks/useT';
import { formatTokens } from '../../lib/formatTokens';
import { saveSpendCaps, useGlobalDispatchCap } from '../../state/globalDispatchCap';
import { useQuotaRate, useQuotaShare } from '../../state/quotaRate';
import { money } from '../../../../shared/usage-amount';
import { capBoxValue, capCentsOf, capUnit } from './spendFormat';

/** What is being typed into a box right now. `undefined` = nothing is, so the
 *  box shows the cap the store holds. */
interface CapDraft { task?: string; day?: string }

export function SpendCapControl() {
  const tr = useT();
  const s = useGlobalDispatchCap();
  const spend = s.spend;
  const rate = useQuotaRate();
  const quotaOf = useQuotaShare();
  const locale = useLocale();
  // THE STORE IS THE VALUE, the draft is only what a finger is in the middle of.
  //
  // The boxes are typed into, so the typed text cannot go straight to the server:
  // that would be one write per keystroke and a value coming back rewritten
  // mid-word. The write happens when the field loses focus, or on Enter.
  //
  // What is NOT here any more is the mirror. The cap used to be copied into two
  // `useState`s by an effect that re-ran on every change of the authoritative
  // value, and a synchronous `setState` inside an effect paints the stale text
  // first and then renders again over it (`react-hooks/set-state-in-effect`
  // says exactly this). There is no second source to synchronise with: the
  // store already IS the value, so the box reads it directly and only falls
  // back to a local string while somebody is editing. The draft is dropped on
  // commit, which is the moment the store becomes right again.
  const [draft, setDraft] = useState<CapDraft>({});
  const [saveFailed, setSaveFailed] = useState(false);

  if (!spend) return null;

  const unit = capUnit(spend.payment, rate);
  const dollars = unit?.kind === 'dollars';
  const amount = (cents: number) => (dollars ? money(cents, locale) : quotaOf(cents / 100));

  const commit = (which: 'task' | 'day', raw: string) => {
    const cents = capCentsOf(raw, capBoxValue(which === 'task' ? spend.capTaskCents : spend.capDayCents, unit), unit);
    if (cents === null) { setDraft((d) => ({ ...d, [which]: undefined })); return; }
    write(which, cents);
  };

  const write = (which: 'task' | 'day', cents: number) => {
    setSaveFailed(false);
    void saveSpendCaps(which === 'task' ? { perTaskCents: cents } : { perDayCents: cents })
      .then((ok) => { if (!ok) setSaveFailed(true); });
    // `saveSpendCaps` publishes the new value optimistically and synchronously,
    // so letting the draft go here shows the committed cap, not the old one.
    setDraft((d) => ({ ...d, [which]: undefined }));
  };

  const capTask = spend.capTaskCents;
  const capDay = spend.capDayCents;
  const overDay = capDay > 0 && spend.cents24h >= capDay;
  const perTask = draft.task ?? capBoxValue(capTask, unit);
  const perDay = draft.day ?? capBoxValue(capDay, unit);

  return (
    <div className="space-y-1" data-testid="spend-cap-control">
      <p className="text-mini font-semibold uppercase tracking-wide text-app-text-muted">
        {tr('board.spend.title')}
      </p>

      {/* THE NUMBER, always. The total beside the window: 24 hours says whether
          last night went wrong, the total says what the whole thing has cost. */}
      <p className={unit === null ? 'text-mini leading-snug text-app-text-secondary' : 'text-compact font-medium text-app-text-heading'} data-testid="spend-24h">
        {unit === null ? tr(spend.payment === 'plan' ? 'board.spend.noHistory' : 'board.spend.unknownPayment') : tr('board.spend.window', { amount: amount(spend.cents24h) })}
        {unit !== null && spend.centsTotal > 0 && (
          <span className="font-normal text-app-text-secondary">
            {' · '}{tr('board.spend.total', { amount: amount(spend.centsTotal) })}
          </span>
        )}
      </p>
      {spend.unpriced24h > 0 && (
        <p className="text-mini leading-snug text-app-text-secondary" data-testid="spend-unpriced">
          {tr(dollars ? 'board.spend.unpricedDollars' : 'board.spend.unpriced', { tokens: formatTokens(spend.unpriced24h) })}
        </p>
      )}

      {/* THE CAPS. Empty = no limit, and the placeholder says so, not a tooltip.
          «Remove» stays OUT of the label: a label passes its click to the first
          control inside it, and a tap on the words would take the cap off. */}
      <div className="space-y-1 pt-0.5">
        <div className="flex items-center gap-1">
          <label className="flex min-w-0 flex-1 items-center justify-between gap-3">
            <span className="text-mini text-app-text-muted">{tr(dollars ? 'board.spend.capTaskDollars' : 'board.spend.capTask')}</span>
            <input
              type="number"
              min={0}
              step="any"
              placeholder={tr(capTask > 0 ? 'board.spend.capOn' : 'board.spend.capNone')}
              data-testid="spend-cap-task"
              value={perTask}
              disabled={s.saving || unit === null}
              onChange={(e) => { const v = e.target.value; setDraft((d) => ({ ...d, task: v })); }}
              onBlur={(e) => commit('task', e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') commit('task', (e.target as HTMLInputElement).value); }}
              className="h-6 w-24 shrink-0 rounded bg-black/5 dark:bg-white/5 px-1.5 py-0.5 text-right text-app-text outline-none coarse:h-11"
            />
          </label>
          {unit === null && capTask > 0 && (
            <Button size="sm" variant="ghost" testId="spend-cap-task-clear" onClick={s.saving ? false : () => write('task', 0)}>
              {tr('board.spend.capClear')}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-1">
          <label className="flex min-w-0 flex-1 items-center justify-between gap-3">
            <span className="text-mini text-app-text-muted">{tr(dollars ? 'board.spend.capDayDollars' : 'board.spend.capDay')}</span>
            <input
              type="number"
              min={0}
              step="any"
              placeholder={tr(capDay > 0 ? 'board.spend.capOn' : 'board.spend.capNone')}
              data-testid="spend-cap-day"
              value={perDay}
              disabled={s.saving || unit === null}
              onChange={(e) => { const v = e.target.value; setDraft((d) => ({ ...d, day: v })); }}
              onBlur={(e) => commit('day', e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') commit('day', (e.target as HTMLInputElement).value); }}
              className="h-6 w-24 shrink-0 rounded bg-black/5 dark:bg-white/5 px-1.5 py-0.5 text-right text-app-text outline-none coarse:h-11"
            />
          </label>
          {unit === null && capDay > 0 && (
            <Button size="sm" variant="ghost" testId="spend-cap-day-clear" onClick={s.saving ? false : () => write('day', 0)}>
              {tr('board.spend.capClear')}
            </Button>
          )}
        </div>
      </div>
      {spend.payment === 'mixed' && (
        // Two bills, one cap: the person has to know the share also stops the work paid per use, and at how much.
        <p className="text-mini leading-snug text-app-text-secondary" data-testid="spend-cap-mixed">
          {dollars ? tr('board.spend.mixedNoHistory')
            : capTask > 0 && capDay > 0 ? tr('board.spend.mixedBoth', { task: money(capTask, locale), day: money(capDay, locale) })
            : capTask > 0 ? tr('board.spend.mixedTask', { task: money(capTask, locale) })
            : capDay > 0 ? tr('board.spend.mixedDay', { day: money(capDay, locale) })
            : tr('board.spend.mixed')}
        </p>
      )}
      {saveFailed && (
        <p role="alert" className="text-mini leading-snug text-red-500" data-testid="spend-cap-error">
          {tr('board.spend.saveFailed')}
        </p>
      )}

      {/* THE DISTANCE from the cap, and ONLY if there is a cap. Without one this
          line does not exist: there is no distance from a limit nobody chose, and
          printing one would be inventing an alarm. */}
      {capDay > 0 && (
        <p
          data-testid="spend-cap-distance"
          className={`text-mini leading-snug ${overDay ? 'text-amber-800 dark:text-amber-300' : 'text-app-text-secondary'}`}
        >
          {unit === null
            // The part of the cap already used needs no rate: spend and cap are in the same unit.
            ? tr(overDay ? 'board.spend.overDayPlain' : 'board.spend.usedDay', { pct: Math.floor((spend.cents24h / capDay) * 100) })
            : overDay
              ? tr('board.spend.overDay', { spent: amount(spend.cents24h), cap: amount(capDay) })
              : tr('board.spend.leftDay', { amount: amount(Math.max(0, capDay - spend.cents24h)) })}
        </p>
      )}
      {capTask > 0 && (
        <p className="text-mini leading-snug text-app-text-secondary" data-testid="spend-cap-task-note">
          {unit === null ? tr('board.spend.capTaskNotePlain') : tr('board.spend.capTaskNote', { cap: amount(capTask) })}
        </p>
      )}
      {unit !== null && capTask === 0 && capDay === 0 && (
        <p className="text-mini leading-snug text-app-text-faint" data-testid="spend-cap-off">
          {tr('board.spend.noCaps')}
        </p>
      )}
    </div>
  );
}
