/**
 * THE WAITS OF A CHAT THAT HAVE A BANNER OF THEIR OWN (a mail, a fact of this
 * computer), in the few words the row over the composer has room for: who or
 * what, and until when. Same reading as the banners, never a second one
 * (CHAT-WORK-01, MAIL-06, LOCALWAIT-01).
 */
import '../lib/chatWorkWords';
import { isToday, waitTime } from '../components/Chat/closeWaits';
import { localWaitSubject, type LocalWaitView } from './localWaits';
import type { MailWaitView } from './mailWaits';

export interface OwnWait {
  key: string;
  kind: 'mail' | 'local';
  /** Who or what is waited for, in the banner's words. */
  text: string;
  /** Until when, or when it ran out. */
  until: string;
  /** Why it cannot be answered: no mailbox, a reading that failed. */
  trouble?: string;
  expired: boolean;
}

type Tr = (key: string, values?: Record<string, string | number>) => string;

/** The last part of a path is what a person recognises on one line. */
const shortTarget = (w: LocalWaitView) => (w.kind === 'file' ? w.target.split(/[\\/]/).filter(Boolean).pop() ?? w.target : w.target);

/** «until 03:00», or with the day when it is not today. */
const untilWords = (iso: string, tr: Tr, locale: string) => tr(isToday(iso) ? 'chat.now.untilHour' : 'chat.now.untilDay', { at: waitTime(iso, locale) });

/** The open ones first: an expired mail wait is still told, after them. */
export function ownWaits(mail: readonly MailWaitView[], local: readonly LocalWaitView[], tr: Tr, locale: string): OwnWait[] {
  const out: OwnWait[] = [
    ...mail.map((w): OwnWait => {
      const expired = w.health === 'expired';
      const trouble = w.health === 'noMailbox' ? tr('mailWait.noMailbox', { mailbox: w.mailbox })
        : w.health === 'lastReadFailed' ? tr('mailWait.lastReadFailed', { n: w.failures, error: w.error ?? '' }) : undefined;
      return {
        key: `mail:${w.id}`, kind: 'mail', expired, ...(trouble ? { trouble } : {}),
        text: tr(expired ? 'mailWait.shortExpired' : 'mailWait.short', { from: w.from }),
        until: expired ? tr('mailWait.expiredOn', { expires: waitTime(w.expiresAt, locale) }) : untilWords(w.expiresAt, tr, locale),
      };
    }),
    ...local.map((w): OwnWait => ({
      key: `local:${w.id}`, kind: 'local', expired: false,
      text: tr(localWaitSubject(w), { target: shortTarget(w), text: w.contains ?? '' }),
      until: untilWords(w.expiresAt, tr, locale),
    })),
  ];
  return out.sort((a, b) => Number(a.expired) - Number(b.expired));
}
