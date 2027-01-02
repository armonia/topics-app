/**
 * THE PROJECT'S WEEKLY CAP above the chat's composer and on top of the board
 * (USAGE-33, USAGE-CAP-ANYTIME-01). One quiet line says how much of the cap is
 * used and lets a person change it: always on the board, in a chat only once
 * three quarters of it are used. It turns into the amber strip when there is something to choose: the cap reached, with the three answers the
 * refusal text gives an agent, or a raised cap in its last day.
 */
import { useState, type ReactNode } from 'react';
import { Gauge } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { answerWeeklyBudget, capSteps, formatPct, isRaiseExpiring, useSessionBudgetPath, useWeeklyBudget, WEEKLY_ANSWER_ERROR, type WeeklyAnswer } from '../../hooks/useWeeklyBudgets';
import { CHAT_STRIP } from '../../lib/chatStripStyles';
import { Segmented } from './Segmented';

const BTN = 'rounded px-2 py-1 text-mini font-medium coarse:min-h-11 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40';

/** `sessionKey`: the chat's session; a card's chat shows its board's project, wherever it runs. */
export function WeeklyBudgetStrip({ projectPath, sessionKey, surface }: { projectPath?: string | null; sessionKey?: string | null; surface: 'chat' | 'board' }) {
  const tr = useT();
  const sessionPath = useSessionBudgetPath(sessionKey);
  const row = useWeeklyBudget(sessionPath ?? projectPath);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState<keyof typeof WEEKLY_ANSWER_ERROR | 'passed' | 'left' | null>(null);
  if (!row) return null;
  const answer = async (action: WeeklyAnswer, pct?: number) => {
    setBusy(true);
    const outcome = await answerWeeklyBudget(row.hubProject, action, pct);
    setBusy(false);
    setNote(outcome !== 'ok' ? outcome : action === 'continue' ? 'passed' : action === 'leave' ? 'left' : null);
  };
  const shares = { used: formatPct(row.usedPct), cap: formatPct(row.capPct), base: formatPct(row.baseCapPct) };
  const failed = note === 'failed' || note === 'person_only' ? tr(WEEKLY_ANSWER_ERROR[note]) : null;
  const button = (id: string, onClick: () => void, words: ReactNode, ink = 'text-amber-900 dark:text-amber-100') => (
    <button type="button" data-testid={`weekly-budget-${id}`} disabled={busy} onClick={onClick} className={`${BTN} ${ink}`}>{words}</button>
  );

  const expiring = !row.over && isRaiseExpiring(row, Date.now());
  if (note !== 'left' && (row.over || expiring)) {
    return (
      <div
        data-testid={`weekly-budget-strip-${surface}`}
        data-reason={row.over ? 'over' : 'expiring'}
        role="status"
        className={`${CHAT_STRIP} flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-800/40 dark:bg-amber-900/20`}
      >
        <Gauge className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        <div className="min-w-0 flex-1 basis-48">
          <div className="text-mini font-medium text-amber-800 dark:text-amber-200">
            {tr(row.over ? 'weeklyBudget.strip.title' : 'weeklyBudget.expiring.title', shares)}
          </div>
          <div className="text-mini text-amber-700 dark:text-amber-300">
            {failed ?? tr(note === 'passed' ? 'weeklyBudget.strip.passed' : row.over ? 'weeklyBudget.strip.detail' : 'weeklyBudget.expiring.detail', shares)}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {row.over ? <>
            {button('continue', () => { void answer('continue'); }, tr('weeklyBudget.continue'))}
            {button('raise', () => { void answer('raise', row.suggestedRaisePct); }, `${tr('weeklyBudget.raise', { pct: formatPct(row.suggestedRaisePct) })} ${tr('weeklyBudget.raiseUntil')}`)}
            {button('leave', () => { void answer('leave'); }, tr('weeklyBudget.leave'), 'text-amber-800 dark:text-amber-300')}
          </> : <>
            {button('raise', () => { void answer('renew', row.capPct); }, `${tr('weeklyBudget.raise', { pct: shares.cap })} ${tr('weeklyBudget.raiseNext')}`)}
            {button('expire', () => setNote('left'), tr('weeklyBudget.expiring.let'), 'text-amber-800 dark:text-amber-300')}
          </>}
        </div>
      </div>
    );
  }

  if (surface === 'chat' && row.usedPct < row.capPct * 0.75) return null;
  return (
    <div data-testid={`weekly-budget-line-${surface}`} className={`${CHAT_STRIP} flex shrink-0 flex-wrap items-center gap-x-2 px-3 text-mini text-app-text-muted ${surface === 'board' ? 'pt-1.5' : ''}`}>
      <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="tabular-nums" title={tr(`weeklyBudget.meter.title.${row.capSource}`, shares)}>{tr('weeklyBudget.line', shares)}</span>
      <button type="button" data-testid="weekly-budget-change" aria-expanded={open} onClick={() => setOpen((was) => !was)} className="tap-expand-y rounded px-1 font-medium text-app-text-secondary hover:bg-app-hover">
        {tr('weeklyBudget.change')}
      </button>
      {open && (
        <div className="flex basis-full flex-col gap-1 py-1">
          <Segmented
            value={String(row.capPct)}
            options={capSteps(row.capPct).map((pct) => ({ value: String(pct), label: formatPct(pct) }))}
            onChange={(pct) => { void answer('raise', Number(pct)); }}
            ariaLabel={tr('weeklyBudget.change')}
            testId="weekly-budget-cap"
            className="max-w-md"
            disabled={busy}
          />
          <span role="status">{failed ?? tr('weeklyBudget.changeHint', shares)}</span>
        </div>
      )}
    </div>
  );
}
