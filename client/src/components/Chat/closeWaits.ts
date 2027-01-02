/** What a chat waits for, in the person's words, and the request to archive it: shared by every surface that says how a chat stands. */
import '../../lib/chatWorkWords';
import type { CloseHandoffOffer, CloseWait } from '../../../../shared/close-state';
import type { useT } from '../../hooks/useT';

export interface ArchiveRequest {
  topicId: string;
  /** Set when the waits of the chat go to this one before the archive. */
  handoffTo?: CloseHandoffOffer;
}

export const requestArchive = (detail: ArchiveRequest) =>
  window.dispatchEvent(new CustomEvent<ArchiveRequest>('topic-archive-requested', { detail }));

/** One reason in the person's words; the server leaves the label empty when the kind says it all. */
export function waitText(wait: CloseWait, tr: ReturnType<typeof useT>, locale: string): string {
  switch (wait.kind) {
    case 'pr':
      return wait.prNumber ? `PR #${wait.prNumber}` : wait.label || 'PR';
    case 'time':
      return wait.at ? waitTime(wait.at, locale) : wait.label || tr('chat.closeWait.time');
    case 'question':
      return tr('chat.closeWait.question');
    case 'goal':
      return wait.label ? tr('chat.closeWait.goalNamed', { label: wait.label }) : tr('chat.closeWait.goal');
    default:
      return wait.label || tr(`chat.closeWait.${wait.kind}`);
  }
}

export const isToday = (iso: string): boolean => new Date(iso).toDateString() === new Date().toDateString();

/** Hour and minute today, with the day otherwise, as the resume picker writes them. */
export function waitTime(iso: string, locale: string): string {
  const d = new Date(iso);
  return isToday(iso)
    ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
    : d.toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}
