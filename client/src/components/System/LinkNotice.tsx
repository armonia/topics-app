import { useEffect, useState } from 'react';
import { DatabaseZap, ServerCog, ShieldOff, WifiOff } from 'lucide-react';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { useT } from '../../hooks/useT';
import {
  ATTEMPT_SHOWN_FROM,
  connectionProgress,
  describeConnection,
  OUTAGE_QUIET_MS,
  RESYNC_STEPS,
  useConnectionProgress,
  type ConnectionProgress,
} from '../../lib/connectionProgress';
import { SystemNotice } from './SystemNotice';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** What the link says at this instant, in words; null when there is nothing to say. */
// eslint-disable-next-line react-refresh/only-export-components -- the words of this notice, tested on their own
export function linkWords(progress: ConnectionProgress, now: number, dataNotice: string | null, tr: Translate) {
  const view = describeConnection(progress, now);
  if (!view) {
    return progress.link === 'connected' && dataNotice
      ? { phase: 'cachedData' as const, lead: undefined, title: dataNotice, detail: tr('ws.detail.cached'), danger: false, canRetry: false, waiting: false } : null;
  }
  const elapsed = (s: number) => (s < 60
    ? tr('ws.elapsed.seconds', { s })
    : tr('ws.elapsed.minutes', { m: Math.floor(s / 60), s: String(s % 60).padStart(2, '0') }));
  const details: string[] = [];
  if (view.phase === 'resync') {
    details.push(tr(`ws.step.${view.step ?? 2}`));
    if (view.serverUpdatedTo) details.push(tr('ws.detail.updated', { v: view.serverUpdatedTo }));
  } else if (view.phase === 'refused') {
    details.push(tr('ws.detail.refused'));
  } else {
    if (view.sinceS !== null) details.push(tr(progress.firstBoot ? 'ws.detail.waiting' : 'ws.detail.since', { t: elapsed(view.sinceS) }));
    if (view.attempt >= ATTEMPT_SHOWN_FROM) details.push(tr('ws.detail.attempt', { n: view.attempt }));
  }
  const waiting = view.retryInS != null && view.retryInS > 0;
  // On the line: what happened and when it is tried again. The rest is in the explanation.
  const name = view.phase === 'resync' ? tr('ws.phase.resync', { n: view.step ?? 2, m: RESYNC_STEPS })
    : view.phase === 'reconnecting' ? tr('notices.link.lost') : tr(`ws.phase.${view.phase}`);
  const next = view.phase === 'reconnecting' || (waiting && view.phase !== 'refused') ? (waiting ? tr('notices.link.retryIn', { s: view.retryInS! }) : tr('notices.link.retrying')) : null;
  return {
    phase: view.phase,
    lead: next ? name : undefined,
    title: next ?? name,
    detail: details.join(' · '),
    danger: view.phase === 'offline' || view.phase === 'refused',
    canRetry: view.phase !== 'resync',
    waiting,
  };
}

/**
 * The connection alarm, phase by phase (CONNECTION-PROGRESS-01), and the only
 * surface that speaks about the link.
 *
 * It reads only `connectionProgress`, the same store the socket hook writes
 * and reads its status from: one source, so the row can never disagree with
 * the hook. An outage shorter than `OUTAGE_QUIET_MS` never shows, and neither
 * does the resync («step 2 of 3») that ends it.
 * When there is nothing to say it renders nothing at all, padding included, so
 * no bar and no height.
 */
export function LinkNotice({ dataNotice = null }: { /** A data fetch failed while the socket is up («cached data»). */ dataNotice?: string | null }) {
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

  const words = linkWords(progress, Math.max(now, progress.openedAt ?? 0, progress.lostAt ?? 0), dataNotice, tr);
  if (!words) return null;
  const Icon = words.phase === 'cachedData' ? DatabaseZap
    : words.phase === 'refused' ? ShieldOff
      : words.danger ? WifiOff
        : words.phase === 'serverRestarting' ? ServerCog : null;
  return (
    <SystemNotice
      id="link"
      tone={words.danger ? 'danger' : 'wait'}
      icon={Icon ? <Icon size={14} aria-hidden="true" /> : <SparkLoader size={12} activity="sync" className={words.waiting ? 'opacity-60' : ''} />}
      lead={words.lead}
      title={words.title}
      testId="ws-connection-status"
      phase={words.phase}
      actions={words.canRetry ? [{ label: tr('ws.retryNow'), testId: 'ws-retry-now', run: () => connectionProgress.retryNow() }] : []}
    >
      <p data-testid="ws-connection-detail" className="tabular-nums">{words.detail}</p>
    </SystemNotice>
  );
}
