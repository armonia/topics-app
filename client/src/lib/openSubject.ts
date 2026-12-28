import { TERMINAL_SUBJECT_PREFIX, topicIdOfSubject } from '../../../shared/attention';
import { notificationTargetUrl } from '../../../shared/notification-log';
import { openDeepLinkInApp } from './deepLinkEntry';
import { openAutomation } from '../state/automationTarget';
import type { InboxItem } from './inboxModel';

export function openSubject(item: Pick<InboxItem, 'kind' | 'id' | 'title' | 'url'>): void {
  if (item.url) { openDeepLinkInApp(item.url); return; }
  // A scheduled job has no page of its own: it opens in Automations, on its row.
  if (item.kind === 'job') openAutomation(`job:${item.id}`);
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
