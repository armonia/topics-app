/**
 * The waits for a mail, read from the server (`GET /api/mail-waits`). One hook for every screen that shows them:
 * the card drawer and the chat pass their owner, the list of open waits passes none. It reads again when the
 * server says a wait changed (frame `mail-wait:changed`) or a card does (a wake puts it back in the queue);
 * `serverWaits.ts` does the rest.
 */
import { useServerWaits } from './serverWaits';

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

export function mailWaitsPath(owner?: MailWaitOwner): string {
  return owner ? `/api/mail-waits?owner_kind=${owner.kind}&owner_id=${encodeURIComponent(owner.id)}` : '/api/mail-waits';
}

const cancelPath = (id: string) => `/api/mail-waits/${encodeURIComponent(id)}`;

export function useMailWaits(owner?: MailWaitOwner) {
  return useServerWaits<MailWaitView>(mailWaitsPath(owner), cancelPath, ['mail-wait:changed', 'task:updated']);
}
