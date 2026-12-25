import { useEffect, useState } from 'react';
import { WifiOff, ServerCog, RotateCw, ShieldOff, DatabaseZap } from 'lucide-react';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { IconButton } from '../../ui/primitives/Button';
import { SEGNALE_ATTESA, SEGNALE_GUASTO, PALLINO_ATTESA } from './chromeSignals';
import { useT } from '@/hooks/useT';
import {
  ATTEMPT_SHOWN_FROM,
  connectionProgress,
  describeConnection,
  OUTAGE_QUIET_MS,
  RESYNC_STEPS,
  useConnectionProgress,
} from '@/lib/connectionProgress';

/**
 * The connection alarm, phase by phase (CONNECTION-PROGRESS-01), and the only
 * surface that speaks about the link.
 *
 * It reads only `connectionProgress`, the same store the socket hook writes
 * and reads its status from: one source, so the row can never disagree with
 * the hook. An outage shorter than `OUTAGE_QUIET_MS` never shows, and neither
 * does the resync («step 2 of 3») that ends it.
 * When there is nothing to say it renders nothing at all, padding included, so
 * the phone band reserves no height.
 *
 * ONE SHAPE FOR EVERY PHASE. Each phase used to bring its own layout: the
 * resync added a bar line, a long detail wrapped to a second line, the retry
 * button came and went, and the «cached data» notice was a different pill
 * underneath. On the phone (10/12) a drop walked through four heights in a few
 * seconds and the band jumped at each one. Now the pill always has the same
 * three lines (title, bar slot, one-line detail) and the same button slot;
 * a phase changes words, icon and bar fill, with a short cross-fade, never the
 * box. The bar slot stays empty outside the resync: retries have no total, so
 * no bar is drawn there.
 */
export function ConnectionStatusRow({ padLeft, padRight, row = 'py-1', card = 'border border-app-border bg-app-hover/60', dataNotice = null }: {
  padLeft: string | number;
  padRight: string | number;
  /** Row spacing and pill surface from `TransportAlarms`, so on the phone band it floats like its siblings (no slab). */
  row?: string;
  card?: string;
  /** A data fetch failed while the socket is up («cached data»): same pill, its own phase. */
  dataNotice?: string | null;
}) {
  const tr = useT();
  const progress = useConnectionProgress();
  const [now, setNow] = useState(() => Date.now());

  // The clock ticks only while a row may be up; the first tick is immediate so
  // a row never opens on a stale clock, and one falls where the quiet time ends.
  const ticking = progress.link !== 'connected' || (progress.resyncAfterLoss && progress.synced < RESYNC_STEPS);
  const { lostAt } = progress;
  useEffect(() => {
    if (!ticking) return;
    const first = setTimeout(() => setNow(Date.now()), 0);
    const shown = lostAt === null ? undefined : setTimeout(() => setNow(Date.now()), Math.max(0, lostAt + OUTAGE_QUIET_MS - Date.now()));
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearTimeout(first); clearTimeout(shown); clearInterval(id); };
  }, [ticking, lostAt]);

  const view = describeConnection(progress, Math.max(now, progress.openedAt ?? 0, progress.lostAt ?? 0));
  const cached = !view && progress.link === 'connected' && !!dataNotice;
  if (!view && !cached) return null;

  const elapsed = (s: number) => (s < 60
    ? tr('ws.elapsed.seconds', { s })
    : tr('ws.elapsed.minutes', { m: Math.floor(s / 60), s: String(s % 60).padStart(2, '0') }));

  const phase = view ? view.phase : 'cachedData';
  const danger = phase === 'offline' || phase === 'refused';
  const ink = danger ? SEGNALE_GUASTO : SEGNALE_ATTESA;
  const title = !view
    ? (dataNotice ?? '')
    : view.phase === 'resync'
      ? tr('ws.phase.resync', { n: view.step ?? 2, m: RESYNC_STEPS })
      : tr(`ws.phase.${view.phase}`);

  const details: string[] = [];
  if (!view) {
    details.push(tr('ws.detail.cached'));
  } else if (view.phase === 'resync') {
    details.push(tr(`ws.step.${view.step ?? 2}`));
    if (view.serverUpdatedTo) details.push(tr('ws.detail.updated', { v: view.serverUpdatedTo }));
  } else if (view.phase === 'refused') {
    details.push(tr('ws.detail.refused'));
  } else {
    if (view.sinceS !== null) {
      details.push(tr(progress.firstBoot ? 'ws.detail.waiting' : 'ws.detail.since', { t: elapsed(view.sinceS) }));
    }
    if (view.attempt >= ATTEMPT_SHOWN_FROM) {
      details.push(tr('ws.detail.attempt', { n: view.attempt }), view.retryInS !== null && view.retryInS > 0
        ? tr('ws.detail.retryIn', { s: view.retryInS })
        : tr('ws.detail.trying'));
    }
  }
  const detail = details.join(' · ');
  const waiting = view?.retryInS != null && view.retryInS > 0;
  const Icon = phase === 'cachedData' ? DatabaseZap
    : phase === 'refused' ? ShieldOff
      : danger ? WifiOff
        : phase === 'serverRestarting' ? ServerCog : null;
  // The retry button keeps its slot in every phase; it is only shown where a
  // retry means something (not during the resync, not on cached data).
  const canRetry = !!view && view.phase !== 'resync';
  const filled = view?.phase === 'resync' ? (view.step ?? 2) - 1 : 0;

  return (
    <div className={row} style={{ paddingLeft: padLeft, paddingRight: padRight }}>
      <div
        data-testid="ws-connection-status"
        data-phase={phase}
        title={tr('statusBar.wsTitle')}
        role="status"
        aria-live="polite"
        className={`connection-row flex w-full min-w-0 flex-col gap-1 rounded-lg px-2.5 py-1.5 ${card}`}
      >
        <div className="flex h-6 min-w-0 items-center gap-2">
          {/* The key re-mounts the glyph on a phase change, so it fades in instead of swapping. */}
          <span key={`icon-${phase}`} className="connection-row-fade inline-flex size-4 shrink-0 items-center justify-center">
            {Icon
              ? <Icon aria-hidden="true" className={`size-4 ${ink}`} />
              : <SparkLoader activity="sync" className={`${ink} ${waiting ? 'opacity-60' : ''}`} />}
          </span>
          <span key={`title-${title}`} className={`connection-row-fade min-w-0 flex-1 truncate text-compact font-medium transition-colors ${ink}`}>{title}</span>
          <span className={canRetry ? '' : 'invisible'} aria-hidden={canRetry ? undefined : true}>
            {/* Icon only: in the narrow sidebar column the phase name needs the width.
                The pseudo-element grows the size-6 button to a 44-point touch target
                without growing the row. */}
            <IconButton
              icon={RotateCw}
              label={tr('ws.retryNow')}
              onClick={() => connectionProgress.retryNow()}
              className="h-6 w-6 before:absolute before:-inset-2.5 before:content-['']"
            />
          </span>
        </div>
        {/* The bar slot is always there, so the resync does not add a line. A
            determinate fill only in the resync: the one phase whose total is known. */}
        <div className={`flex h-1 gap-1 ${view?.phase === 'resync' ? '' : 'invisible'}`} aria-hidden="true" data-testid={view?.phase === 'resync' ? 'ws-resync-bar' : undefined}>
          {Array.from({ length: RESYNC_STEPS }, (_, i) => (
            <span key={i} className={`h-1 flex-1 rounded-xs transition-colors duration-base ${i < filled ? PALLINO_ATTESA : 'bg-app-border'}`} />
          ))}
        </div>
        <span data-testid="ws-connection-detail" title={detail} className="block truncate text-mini leading-snug text-app-text-secondary tabular-nums">
          {detail}
        </span>
      </div>
    </div>
  );
}
