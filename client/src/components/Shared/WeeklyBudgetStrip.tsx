/**
 * THE WEEKLY CAP REACHED, as a strip above the chat's composer and on top of
 * the board (USAGE-33). It never only refuses: three answers, the same ones
 * the refusal text gives an agent, acting on the next turn without a restart.
 */
import { useState } from 'react';
import { Gauge } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { answerWeeklyBudget, formatPct, useSessionBudgetPath, useWeeklyBudget, WEEKLY_ANSWER_ERROR } from '../../hooks/useWeeklyBudgets';
import { CHAT_STRIP } from '../../lib/chatStripStyles';

const BTN = 'rounded px-2 py-1 text-mini font-medium coarse:min-h-11 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40';

/** `sessionKey`: the chat's session; a card's chat shows its board's project, wherever it runs. */
export function WeeklyBudgetStrip({ projectPath, sessionKey, surface }: { projectPath?: string | null; sessionKey?: string | null; surface: 'chat' | 'board' }) {
  const tr = useT();
  const sessionPath = useSessionBudgetPath(sessionKey);
  const row = useWeeklyBudget(sessionPath ?? projectPath);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<keyof typeof WEEKLY_ANSWER_ERROR | 'passed' | 'left' | null>(null);
  if (!row || !row.over || note === 'left') return null;
  const answer = async (action: 'continue' | 'raise' | 'leave') => {
    setBusy(true);
    const outcome = await answerWeeklyBudget(row.hubProject, action, action === 'raise' ? row.suggestedRaisePct : undefined);
    setBusy(false);
    setNote(outcome !== 'ok' ? outcome : action === 'continue' ? 'passed' : action === 'leave' ? 'left' : null);
  };
  return (
    <div
      data-testid={`weekly-budget-strip-${surface}`}
      role="status"
      className={`${CHAT_STRIP} flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-800/40 dark:bg-amber-900/20`}
    >
      <Gauge className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      <div className="min-w-0 flex-1 basis-48">
        <div className="text-mini font-medium text-amber-800 dark:text-amber-200">
          {tr('weeklyBudget.strip.title', { used: formatPct(row.usedPct), cap: formatPct(row.capPct) })}
        </div>
        <div className="text-mini text-amber-700 dark:text-amber-300">
          {note === 'failed' || note === 'person_only' ? tr(WEEKLY_ANSWER_ERROR[note]) : note === 'passed' ? tr('weeklyBudget.strip.passed') : tr('weeklyBudget.strip.detail')}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" data-testid="weekly-budget-continue" disabled={busy} onClick={() => { void answer('continue'); }} className={`${BTN} text-amber-900 dark:text-amber-100`}>
          {tr('weeklyBudget.continue')}
        </button>
        <button type="button" data-testid="weekly-budget-raise" disabled={busy} onClick={() => { void answer('raise'); }} className={`${BTN} text-amber-900 dark:text-amber-100`}>
          {tr('weeklyBudget.raise', { pct: formatPct(row.suggestedRaisePct) })} {tr('weeklyBudget.raiseUntil')}
        </button>
        <button type="button" data-testid="weekly-budget-leave" disabled={busy} onClick={() => { void answer('leave'); }} className={`${BTN} text-amber-800 dark:text-amber-300`}>
          {tr('weeklyBudget.leave')}
        </button>
      </div>
    </div>
  );
}
