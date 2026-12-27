import { topicIdOfSubject } from '../../../shared/attention';
import { notificationTargetUrl } from '../../../shared/notification-target';
import { openDeepLinkInApp } from './deepLinkEntry';
import type { InboxItem } from './inboxModel';

export function openSubject(item: Pick<InboxItem, 'kind' | 'id' | 'title' | 'url'>): void {
  if (item.url) { openDeepLinkInApp(item.url); return; }
  if (item.kind === 'terminal') {
    window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: item.id, name: item.title } }));
  }
}

/** The same from the subject alone, for a chat of the needs-you list: a chat, or an agent in a terminal. */
export function openChatSubject(subject: string, title: string): void {
  const topicId = topicIdOfSubject(subject);
  openSubject(topicId
    ? { kind: 'chat', id: topicId, title, url: notificationTargetUrl('topic', topicId) }
    : { kind: 'terminal', id: subject.slice(TERMINAL_SUBJECT_PREFIX.length), title, url: null });
}
