/**
 * The waits for a mail, read from the server (`GET /api/mail-waits`). One hook for every screen that shows them:
 * the card drawer and the chat pass their owner, the list of open waits passes none. It reads again when the
 * server says a wait changed (frame `mail-wait:changed`), when a card changes (a wake puts it back in the queue)
 * and every half minute, because an expiry or a failed read sends no frame of its own.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/shell/net';
import { subscribeFrames } from '../lib/wsFrameBus';

export type MailWaitHealth = 'ok' | 'noMailbox' | 'lastReadFailed' | 'expired';

export interface MailWaitView {
  id: string;
  ownerKind: 'card' | 'chat';
  ownerId: string;
  mailbox: string;
  from: string;
  subjectContains: string | null;
  since: string;
  expiresAt: string;
  status: 'open' | 'matched' | 'expired' | 'cancelled';
  health: MailWaitHealth;
  error: string | null;
  failures: number;
}

export interface MailWaitOwner { kind: 'card' | 'chat'; id: string }

const POLL_MS = 30_000;
const SETTLE_MS = 250;

export function mailWaitsPath(owner?: MailWaitOwner): string {
  return owner ? `/api/mail-waits?owner_kind=${owner.kind}&owner_id=${encodeURIComponent(owner.id)}` : '/api/mail-waits';
}

export function useMailWaits(owner?: MailWaitOwner) {
  const [waits, setWaits] = useState<MailWaitView[]>([]);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const path = mailWaitsPath(owner);
  const seq = useRef(0);

  const read = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const res = await apiFetch(path);
      if (!res.ok) return;
      const body = (await res.json()) as { waits?: MailWaitView[] };
      if (mine === seq.current) setWaits(Array.isArray(body.waits) ? body.waits : []);
    } catch { /* offline: the next round reads again */ }
  }, [path]);

  useEffect(() => {
    const first = setTimeout(() => { void read(); }, 0);
    const sequence = seq;
    let settle: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      if (settle !== null) return;
      settle = setTimeout(() => { settle = null; void read(); }, SETTLE_MS);
    };
    const drop = subscribeFrames(soon, { types: ['mail-wait:changed', 'task:updated'] });
    const poll = setInterval(() => { void read(); }, POLL_MS);
    return () => { drop(); clearTimeout(first); clearInterval(poll); if (settle !== null) clearTimeout(settle); sequence.current++; };
  }, [read]);

  const cancel = useCallback(async (id: string) => {
    setCancelling(id);
    setFailed(false);
    try {
      const res = await apiFetch(`/api/mail-waits/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) setFailed(true);
    } catch { setFailed(true); }
    setCancelling(null);
    await read();
  }, [read]);

  return { waits, cancel, cancelling, failed };
}
