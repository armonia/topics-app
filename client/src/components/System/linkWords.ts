import { ATTEMPT_SHOWN_FROM, describeConnection, RESYNC_STEPS, type ConnectionProgress } from '../../lib/connectionProgress';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** What the link says at this instant, in words; null when there is nothing to say. */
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
