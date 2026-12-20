import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, RefreshCw, UserRound, X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { connectionsApi, type ConnectionAnswer, type ConnectionRequest, type ConnectionRow } from '../../lib/api';
import { Button } from '../../ui/primitives/Button';
import { Spinner } from '../Shared/Spinner';

/**
 * ACCESS: the one list of every login and token the system depends on, with
 * its state, the time of the last check and a Renew button (card 3f468723).
 * It shows state only: the secrets stay where they live.
 */
const TONE: Record<ConnectionRow['status'], string> = {
  valid: 'text-app-text-secondary',
  expiring: 'text-app-text-secondary',
  expired: 'text-amber-500',
  'needs-person': 'text-red-500',
  unknown: 'text-app-text-secondary',
};

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '';
}

export function ConnectionsSection() {
  const t = useT();
  const [rows, setRows] = useState<ConnectionRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [requests, setRequests] = useState<ConnectionRequest[]>([]);
  const [answering, setAnswering] = useState<string | null>(null);
  const [answerFailed, setAnswerFailed] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    connectionsApi.list()
      .then((r) => { if (alive.current) setRows(r); })
      .catch(() => { if (alive.current) setFailed(true); });
    // The requests are a second read: a failure leaves the list usable.
    connectionsApi.requests()
      .then((r) => { if (alive.current) setRequests(r); })
      .catch(() => {});
    return () => { alive.current = false; };
  }, []);

  const renew = useCallback(async (id: string) => {
    setBusy(id);
    try {
      const next = await connectionsApi.renew(id);
      if (alive.current) setRows((cur) => (cur ?? []).map((r) => (r.id === id ? next : r)));
    } catch {
      if (alive.current) setFailed(true);
    } finally {
      if (alive.current) setBusy(null);
    }
  }, []);

  const answer = useCallback(async (id: string, choice: ConnectionAnswer) => {
    setAnswering(id);
    setAnswerFailed(null);
    try {
      const out = await connectionsApi.answer(id, choice);
      if (!alive.current) return;
      // Approve that did not fix it leaves the request pending: it stays on screen.
      if (out.request.status !== 'pending') setRequests((cur) => cur.filter((r) => r.id !== id));
      else setAnswerFailed(id);
      if (out.connection) setRows((cur) => (cur ?? []).map((r) => (r.id === out.connection!.id ? out.connection! : r)));
    } catch {
      if (alive.current) setAnswerFailed(id);
    } finally {
      if (alive.current) setAnswering(null);
    }
  }, []);

  const banner = requests.length > 0 && (
    <ul className="flex flex-col gap-2 p-3" data-testid="connection-requests">
      {requests.map((q) => (
        <li key={q.id} className="flex flex-col gap-2 rounded-md border border-red-500/40 bg-red-500/5 p-3" data-testid="connection-request" role="alert">
          <div className="text-prose font-medium">
            {q.account ? t('connections.request.titleAccount', { service: q.service, account: q.account }) : t('connections.request.title', { service: q.service })}
          </div>
          <div className="text-mini text-app-text-secondary">{t('connections.request.hint')}</div>
          {answerFailed === q.id && <div className="text-mini text-red-500">{t('connections.request.failed')}</div>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" icon={Check} onClick={answering === q.id ? false : () => void answer(q.id, 'approve')} testId="connection-request-approve">
              {t('connections.request.approve')}
            </Button>
            <Button size="sm" icon={UserRound} onClick={answering === q.id ? false : () => void answer(q.id, 'other')} testId="connection-request-other">
              {t('connections.request.other')}
            </Button>
            <Button size="sm" variant="danger" icon={X} onClick={answering === q.id ? false : () => void answer(q.id, 'refuse')} testId="connection-request-refuse">
              {t('connections.request.refuse')}
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );

  if (failed && !rows) return <p className="p-3 text-prose text-red-500" role="alert">{t('connections.error')}</p>;
  if (!rows) return <div className="p-3"><Spinner /></div>;
  if (rows.length === 0) return <p className="p-3 text-prose text-app-text-secondary" data-testid="connections-empty">{t('connections.empty')}</p>;

  return (
    <>
    {banner}
    <ul className="flex flex-col divide-y divide-app-border" data-testid="connections-list">
      {rows.map((r) => (
        <li key={r.id} className="flex items-center gap-3 px-3 py-2" data-testid="connection-row" data-status={r.status}>
          <div className="min-w-0 flex-1">
            <div className="truncate text-prose font-medium">{r.name}</div>
            <div className="truncate text-mini text-app-text-secondary">
              {t(`connections.kind.${r.kind}`)}{r.account ? ` · ${r.account}` : ''}{r.usedBy ? ` · ${r.usedBy}` : ''}
            </div>
            <div className="truncate text-mini text-app-text-secondary" data-testid="connection-last-check">
              {r.lastCheckAt ? t('connections.lastCheck', { t: when(r.lastCheckAt) }) : t('connections.neverChecked')}
            </div>
          </div>
          <span className={`flex-none text-mini ${TONE[r.status]}`} data-testid="connection-status">
            {t(`connections.status.${r.status}`, { t: when(r.expiresAt) })}
          </span>
          <Button
            size="sm"
            icon={RefreshCw}
            onClick={busy === r.id ? false : () => void renew(r.id)}
            testId="connection-renew"
          >
            {busy === r.id ? t('connections.renewing') : t('connections.renew')}
          </Button>
        </li>
      ))}
    </ul>
    </>
  );
}
