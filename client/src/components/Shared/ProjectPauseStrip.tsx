/**
 * THE PROJECT'S PAUSE, as a strip: above the composer of every chat of the
 * project and on top of its board. Same text, same three buttons everywhere; the
 * answer goes to the server and the `project:quota` frame that comes back hides
 * the strip in every window at once, this one included.
 */
import { useState } from 'react';
import { useT } from '../../hooks/useT';
import { answerProjectPause, useProjectPause } from '../../hooks/useProjectPause';
import { boardIdForPath } from '../../lib/board';
import { CHAT_STRIP } from '../../lib/chatStripStyles';
import { Button } from '../../ui/primitives/Button';
import { NOTICE_ICON, NOTICE_TEXT } from '../../ui/primitives/notice';

const WarnIcon = NOTICE_ICON.warn;

/** The shares of the day's quota "Allunga" offers as the project's new part. */
const EXTEND_CHOICES = [20, 30, 40, 60, 100];

export function ProjectPauseStrip({ projectPath, surface }: { projectPath?: string | null; surface: 'chat' | 'board' }) {
  const tr = useT();
  const projectId = projectPath ? boardIdForPath(projectPath) : '';
  const pause = useProjectPause(projectId);
  const [busy, setBusy] = useState<'continue' | 'extend' | 'hold' | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!projectId || !pause.paused) return null;
  const answer = async (action: 'continue' | 'extend' | 'hold', pct?: number) => {
    setBusy(action);
    setFailed(false);
    const ok = await answerProjectPause(projectId, action, pct);
    setBusy(null);
    if (!ok) setFailed(true); else setChoosing(false);
  };
  const usedShare = pause.limit ? Math.round(((pause.points24h ?? 0) / pause.limit) * 100) : 0;
  const fmt = (n: number | null) => (n === null ? '?' : (Math.round(n * 10) / 10).toLocaleString());
  const inPoints = pause.measureUnit === 'points';
  const quotaShare = pause.dayQuotaPoints && pause.limit ? Math.round((pause.limit / pause.dayQuotaPoints) * 100) : null;
  const detailKey = inPoints && pause.points24h !== null && pause.limit !== null && pause.dayQuotaPoints !== null && quotaShare !== null
    ? 'projectPause.detail.limitPoints'
    : 'projectPause.detail.limit';
  const held = pause.reason === 'hold-until-tomorrow';
  // Three tiers, read top to bottom: what happened (title), why and what it
  // means (detail), when it starts again on its own; then the choices, each a
  // 44pt target under a finger. Continue is the way out, so it is the primary.
  const tap = 'coarse:h-11';
  return (
    <div
      data-testid={`project-pause-strip-${surface}`}
      data-reason={pause.reason ?? ''}
      role="status"
      className={`${CHAT_STRIP} flex shrink-0 flex-col gap-2 border border-amber-300 bg-amber-50 px-3 py-2.5 dark:border-amber-800/40 dark:bg-amber-900/20`}
    >
      <div className="flex min-w-0 items-start gap-2">
        <WarnIcon size={16} className={`mt-0.5 shrink-0 ${NOTICE_TEXT.warn}`} aria-hidden />
        <div className="min-w-0 flex-1 space-y-0.5 break-words">
          <div className="text-compact font-medium text-app-text">
            {tr(held ? 'projectPause.title.hold' : 'projectPause.title.limit')}
          </div>
          <div className="text-mini text-app-text-secondary">
            {failed ? tr('projectPause.failed') : tr(held ? 'projectPause.detail.hold' : detailKey, { used: usedShare, spent: fmt(pause.points24h), limit: fmt(pause.limit), quota: fmt(pause.dayQuotaPoints), share: quotaShare ?? 0 })}
          </div>
          <div data-testid="project-pause-when" className="text-mini text-app-text-secondary">
            {tr(held ? 'projectPause.when.hold' : 'projectPause.when.limit')}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" className={tap} testId="project-pause-continue" onClick={busy === null && (() => { void answer('continue'); })}>
          {tr('projectPause.continue')}
        </Button>
        {!held && (
          <Button variant="outline" className={tap} testId="project-pause-extend" expanded={choosing} onClick={busy === null && (() => setChoosing((c) => !c))}>
            {tr('projectPause.extend')}
          </Button>
        )}
        {!held && (
          <Button variant="ghost" className={tap} testId="project-pause-hold" onClick={busy === null && (() => { void answer('hold'); })}>
            {tr('projectPause.hold')}
          </Button>
        )}
      </div>
      {choosing && !held && (
        <div data-testid="project-pause-extend-choices" className="flex flex-wrap items-center gap-2">
          <span className="basis-full text-mini text-app-text-secondary">{tr('projectPause.extend.pick')}</span>
          {EXTEND_CHOICES.map((pct) => (
            <Button key={pct} variant="outline" className={`${tap} tabular-nums`} testId={`project-pause-extend-${pct}`} onClick={busy === null && (() => { void answer('extend', pct); })}>
              {pct}%
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
