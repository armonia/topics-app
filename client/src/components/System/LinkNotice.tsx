import { useEffect, useState } from 'react';
import { DatabaseZap, ServerCog, ShieldOff, WifiOff } from 'lucide-react';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { useT } from '../../hooks/useT';
import { connectionProgress, OUTAGE_QUIET_MS, RESYNC_STEPS, useConnectionProgress } from '../../lib/connectionProgress';
import { linkWords } from './linkWords';
import { SystemNotice } from './SystemNotice';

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
