import { useEffect, useState } from 'react';
import { WifiOff, ServerCog, RotateCw } from 'lucide-react';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { SEGNALE_ATTESA, SEGNALE_GUASTO, PALLINO_ATTESA } from './chromeSignals';
import type { ConnectionStatus } from '@/types';
import { useT } from '@/hooks/useT';
import {
  connectionProgress,
  describeConnection,
  RESYNC_STEPS,
  useConnectionProgress,
  type ConnectionView,
} from '@/lib/connectionProgress';

/** «42s», «3m 05s»: the time since the loss, readable at a glance. */
export function formatElapsed(totalS: number): string {
  if (totalS < 60) return `${totalS}s`;
  const m = Math.floor(totalS / 60);
  const s = totalS % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

/**
 * The connection alarm, phase by phase.
 *
 * `wsStatus` is the hook's flicker-suppressed status (it waits 3 s before
 * admitting a loss), so a blip never paints anything. The finer phase comes
 * from `connectionProgress`. The resync row («step 2 of 3») is shown only for
 * a loss that reached the screen (`announced`): a healthy first boot finishes
 * the same three steps in a few milliseconds, and flashing them would be noise.
 */
export function ConnectionStatusRow({ wsStatus }: { wsStatus?: ConnectionStatus }) {
  const tr = useT();
  const progress = useConnectionProgress();
  const [now, setNow] = useState(() => Date.now());
  const disconnectedShown = wsStatus !== undefined && wsStatus !== 'connected';

  // The countdown and the elapsed time tick only while something may be shown;
  // the first tick is immediate so a row never opens on a stale clock.
  const ticking = disconnectedShown || progress.announced;
  useEffect(() => {
    if (!ticking) return;
    const first = setTimeout(() => setNow(Date.now()), 0);
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearTimeout(first); clearInterval(id); };
  }, [ticking]);

  let view: ConnectionView | null = describeConnection(progress, now);
  if (view && view.phase !== 'resync' && !disconnectedShown) view = null;

  if (!view) return null;

  const danger = view.phase === 'offline';
  const ink = danger ? SEGNALE_GUASTO : SEGNALE_ATTESA;
  const title = view.phase === 'resync'
    ? tr('ws.phase.resync', { n: view.step ?? 1, m: RESYNC_STEPS })
    : tr(`ws.phase.${view.phase}`);

  const details: string[] = [];
  if (view.phase === 'resync') {
    details.push(tr(`ws.step.${view.step ?? 1}`));
    if (view.serverUpdatedTo) details.push(tr('ws.detail.updated', { v: view.serverUpdatedTo }));
  } else {
    if (view.sinceS !== null) {
      details.push(tr(progress.firstBoot ? 'ws.detail.waiting' : 'ws.detail.since', { t: formatElapsed(view.sinceS) }));
    }
    if (view.attempt > 0) details.push(tr('ws.detail.attempt', { n: view.attempt }));
    details.push(view.retryInS !== null && view.retryInS > 0
      ? tr('ws.detail.retryIn', { s: view.retryInS })
      : tr('ws.detail.trying'));
  }
  const working = view.phase === 'resync' || view.retryInS === null || view.retryInS === 0;

  return (
    <div
      data-testid="ws-connection-status"
      data-phase={view.phase}
      title={tr('statusBar.wsTitle')}
      role="status"
      aria-live="polite"
      className="flex w-full min-w-0 flex-col gap-1 rounded-lg border border-app-border bg-app-hover/60 px-2.5 py-1.5"
    >
      <div className="flex min-w-0 items-center gap-2">
        {danger
          ? <WifiOff size={15} aria-hidden="true" className={`shrink-0 ${ink}`} />
          : view.phase === 'serverRestarting'
            ? <ServerCog size={15} aria-hidden="true" className={`shrink-0 ${ink}`} />
            : <SparkLoader size={15} activity="sync" className={`shrink-0 ${ink} ${working ? '' : 'opacity-60'}`} />}
        <span className={`min-w-0 flex-1 truncate text-compact font-medium ${ink}`}>{title}</span>
        {view.phase !== 'resync' && (
          <button
            type="button"
            data-testid="ws-retry-now"
            onClick={() => connectionProgress.retryNow()}
            aria-label={tr('ws.retryNow')}
            title={tr('ws.retryNow')}
            // Icon only: in a 240px column the phase name needs the width.
            className="flex shrink-0 items-center rounded-sm p-1 text-app-text-secondary hover:bg-app-hover hover:text-app-text"
          >
            <RotateCw size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {view.phase === 'resync' && (
        // A determinate bar only here: the resync is the one phase whose total is known.
        <div className="flex gap-1" aria-hidden="true" data-testid="ws-resync-bar">
          {Array.from({ length: RESYNC_STEPS }, (_, i) => (
            <span key={i} className={`h-1 flex-1 rounded-xs ${i < (view.step ?? 1) - 1 ? PALLINO_ATTESA : 'bg-app-border'}`} />
          ))}
        </div>
      )}
      <span data-testid="ws-connection-detail" className="text-mini leading-snug text-app-text-secondary tabular-nums">
        {details.join(' · ')}
      </span>
    </div>
  );
}
