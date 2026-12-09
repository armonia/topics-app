import { useEffect, useState } from 'react';
import { WifiOff, ServerCog, RotateCw, ShieldOff } from 'lucide-react';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { IconButton } from '../../ui/primitives/Button';
import { SEGNALE_ATTESA, SEGNALE_GUASTO, PALLINO_ATTESA } from './chromeSignals';
import { useT } from '@/hooks/useT';
import {
  connectionProgress,
  describeConnection,
  RESYNC_STEPS,
  useConnectionProgress,
} from '@/lib/connectionProgress';

/**
 * The connection alarm, phase by phase (CONNECTION-PROGRESS-01).
 *
 * It reads only `connectionProgress`, the same store the socket hook writes
 * and reads its status from: one source, so the row can never disagree with
 * the hook. Not debounced: it appears in the render after the socket drops.
 * The resync («step 2 of 3») shows only after a real loss: a healthy first
 * boot runs the same steps in milliseconds and flashing them would be noise.
 * When there is nothing to say it renders nothing at all, padding included, so
 * the phone band reserves no height.
 */
export function ConnectionStatusRow({ padLeft, padRight, row = 'py-1', card = 'border border-app-border bg-app-hover/60' }: {
  padLeft: string | number;
  padRight: string | number;
  /** Row spacing and pill surface from `TransportAlarms`, so on the phone band it floats like its siblings (no slab). */
  row?: string;
  card?: string;
}) {
  const tr = useT();
  const progress = useConnectionProgress();
  const [now, setNow] = useState(() => Date.now());

  // The clock ticks only while a row may be up; the first tick is immediate so
  // a row never opens on a stale clock.
  const ticking = progress.link !== 'connected' || (progress.resyncAfterLoss && progress.synced < RESYNC_STEPS);
  useEffect(() => {
    if (!ticking) return;
    const first = setTimeout(() => setNow(Date.now()), 0);
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearTimeout(first); clearInterval(id); };
  }, [ticking]);

  const view = describeConnection(progress, Math.max(now, progress.openedAt ?? 0, progress.lostAt ?? 0));
  if (!view) return null;

  const elapsed = (s: number) => (s < 60
    ? tr('ws.elapsed.seconds', { s })
    : tr('ws.elapsed.minutes', { m: Math.floor(s / 60), s: String(s % 60).padStart(2, '0') }));

  const danger = view.phase === 'offline' || view.phase === 'refused';
  const ink = danger ? SEGNALE_GUASTO : SEGNALE_ATTESA;
  const title = view.phase === 'resync'
    ? tr('ws.phase.resync', { n: view.step ?? 2, m: RESYNC_STEPS })
    : tr(`ws.phase.${view.phase}`);

  const details: string[] = [];
  if (view.phase === 'resync') {
    details.push(tr(`ws.step.${view.step ?? 2}`));
    if (view.serverUpdatedTo) details.push(tr('ws.detail.updated', { v: view.serverUpdatedTo }));
  } else if (view.phase === 'refused') {
    details.push(tr('ws.detail.refused'));
  } else {
    if (view.sinceS !== null) {
      details.push(tr(progress.firstBoot ? 'ws.detail.waiting' : 'ws.detail.since', { t: elapsed(view.sinceS) }));
    }
    if (view.attempt > 0) details.push(tr('ws.detail.attempt', { n: view.attempt }));
    details.push(view.retryInS !== null && view.retryInS > 0
      ? tr('ws.detail.retryIn', { s: view.retryInS })
      : tr('ws.detail.trying'));
  }
  const waiting = view.retryInS !== null && view.retryInS > 0;
  const Icon = view.phase === 'refused' ? ShieldOff : danger ? WifiOff : view.phase === 'serverRestarting' ? ServerCog : null;

  return (
    <div className={row} style={{ paddingLeft: padLeft, paddingRight: padRight }}>
      <div
        data-testid="ws-connection-status"
        data-phase={view.phase}
        title={tr('statusBar.wsTitle')}
        role="status"
        aria-live="polite"
        className={`flex w-full min-w-0 flex-col gap-1 rounded-lg px-2.5 py-1.5 ${card}`}
      >
        <div className="flex min-w-0 items-center gap-2">
          {Icon
            ? <Icon size={15} aria-hidden="true" className={`shrink-0 ${ink}`} />
            : <SparkLoader size={15} activity="sync" className={`shrink-0 ${ink} ${waiting ? 'opacity-60' : ''}`} />}
          <span className={`min-w-0 flex-1 truncate text-compact font-medium ${ink}`}>{title}</span>
          {view.phase !== 'resync' && (
            // Icon only: in a 240px column the phase name needs the width.
            <IconButton icon={RotateCw} label={tr('ws.retryNow')} onClick={() => connectionProgress.retryNow()} className="h-6 w-6" />
          )}
        </div>
        {view.phase === 'resync' && (
          // A determinate bar only here: the resync is the one phase whose total is known.
          <div className="flex gap-1" aria-hidden="true" data-testid="ws-resync-bar">
            {Array.from({ length: RESYNC_STEPS }, (_, i) => (
              <span key={i} className={`h-1 flex-1 rounded-xs ${i < (view.step ?? 2) - 1 ? PALLINO_ATTESA : 'bg-app-border'}`} />
            ))}
          </div>
        )}
        <span data-testid="ws-connection-detail" className="text-mini leading-snug text-app-text-secondary tabular-nums">
          {details.join(' · ')}
        </span>
      </div>
    </div>
  );
}
