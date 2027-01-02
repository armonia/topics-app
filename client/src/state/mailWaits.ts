/**
 * The waits for a mail, read from the server (`GET /api/mail-waits`). One hook for every screen that shows them:
 * the card drawer and the chat pass their owner, the list of open waits passes none. All of them share ONE read of
 * the whole list and each keeps its own rows: a window with twenty chats open asks once, not twenty times. It reads
 * again when the server says a wait changed (frame `mail-wait:changed`) or a card that owns one does (a wake puts it
 * back in the queue); `serverWaits.ts` does the rest.
 */
import { useMemo } from 'react';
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

export const MAIL_WAITS_PATH = '/api/mail-waits';
export const MAIL_WAIT_FRAMES = ['mail-wait:changed', 'task:updated'];

/** A card's frame matters only when that card owns a wait on hand: every other card moving is not a reason to read. */
export function concernsMailWaits(frame: unknown, waits: readonly unknown[]): boolean {
  const { type, task } = frame as { type?: string; task?: { id?: unknown } };
  if (type !== 'task:updated') return true;
  return (waits as readonly MailWaitView[]).some((w) => w.ownerKind === 'card' && w.ownerId === task?.id);
}

export function waitsOfOwner(waits: MailWaitView[], owner?: MailWaitOwner): MailWaitView[] {
  return owner ? waits.filter((w) => w.ownerKind === owner.kind && w.ownerId === owner.id) : waits;
}

const cancelPath = (id: string) => `${MAIL_WAITS_PATH}/${encodeURIComponent(id)}`;

export function useMailWaits(owner?: MailWaitOwner) {
  const all = useServerWaits<MailWaitView>(MAIL_WAITS_PATH, cancelPath, MAIL_WAIT_FRAMES, concernsMailWaits);
  const kind = owner?.kind;
  const id = owner?.id;
  const waits = useMemo(() => waitsOfOwner(all.waits, kind && id !== undefined ? { kind, id } : undefined), [all.waits, kind, id]);
  return { ...all, waits };
}
