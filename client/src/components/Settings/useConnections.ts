/** The logins and tokens the system depends on: list, renew, answer a request. */
import '../../lib/i18n-settings-words';
import { useCallback, useEffect, useRef, useState } from 'react';
import { connectionsApi, type ConnectionAnswer, type ConnectionRequest, type ConnectionRow } from '../../lib/api';
import { needsSignature } from '../../lib/apiConnections';
import { CONNECTION_ROUND_MS } from '../../../../shared/connections';

const TONE: Record<ConnectionRow['status'], string> = {
  valid: 'text-app-text-secondary',
  expiring: 'text-app-text-secondary',
  expired: 'text-amber-500',
  'needs-person': 'text-red-500',
  unknown: 'text-app-text-secondary',
};
export const connectionTone = (status: ConnectionRow['status']) => TONE[status];

export function connectionWhen(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '';
}

/** The time the next round will try again: the last check plus one round. */
export function nextConnectionRound(row: ConnectionRow): string {
  return row.lastCheckAt ? connectionWhen(new Date(Date.parse(row.lastCheckAt) + CONNECTION_ROUND_MS).toISOString()) : '';
}

export function useConnections() {
  const [rows, setRows] = useState<ConnectionRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [requests, setRequests] = useState<ConnectionRequest[]>([]);
  const [answering, setAnswering] = useState<string | null>(null);
  const [answerFailed, setAnswerFailed] = useState<{ id: string; key: string } | null>(null);
  const [renewRefused, setRenewRefused] = useState<string | null>(null);
  const alive = useRef(true);

  const reread = useCallback(() => connectionsApi.list()
    .then((r) => { if (alive.current) { setRows(r); setFailed(false); } })
    .catch(() => { if (alive.current) setFailed(true); }), []);

  useEffect(() => {
    alive.current = true;
    void reread();
    // The requests are a second read: a failure leaves the list usable.
    connectionsApi.requests()
      .then((r) => { if (alive.current) setRequests(r); })
      .catch(() => {});
    return () => { alive.current = false; };
  }, [reread]);

  const renew = useCallback(async (id: string) => {
    setBusy(id);
    setRenewRefused(null);
    try {
      const next = await connectionsApi.renew(id);
      if (alive.current) setRows((cur) => (cur ?? []).map((r) => (r.id === id ? next : r)));
    } catch (err) {
      if (!alive.current) return;
      if (needsSignature(err)) setRenewRefused(id);
      else setFailed(true);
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
      else setAnswerFailed({ id, key: 'connections.request.failed' });
      if (out.connection) setRows((cur) => (cur ?? []).map((r) => (r.id === out.connection!.id ? out.connection! : r)));
    } catch (err) {
      if (alive.current) setAnswerFailed({ id, key: needsSignature(err) ? 'connections.needsSignature' : 'connections.request.failed' });
    } finally {
      if (alive.current) setAnswering(null);
    }
  }, []);

  const added = useCallback((row: ConnectionRow) => setRows((cur) => [...(cur ?? []), row]), []);

  return { rows, failed, busy, requests, answering, answerFailed, renewRefused, renew, answer, added, reread };
}
