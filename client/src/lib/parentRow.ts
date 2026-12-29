/**
 * WHERE A SUB-AGENT'S CHAT IS FOUND AGAIN: under its parent's row, or in a tab
 * of its own (TOPIC-LISTED-02).
 *
 * At load the project window closes the tab of a sub-agent's chat, because the
 * sidebar shows it under its parent. That holds only while the parent has a row
 * that does not depend on this very tab: an archived parent has none, and the
 * row of a live one whose tab is closed stands only while a child is open. The
 * tab closed there was the only way back to the chat (23/12).
 */
import type { Topic } from '../types';
import { usePaneStore } from '../state/pane/store';
import { projectPanesLocalKey } from '../state/pane/adapters';
import { agentTopicIds, holdsProjectRow } from './agentSessions';
import { topicBySessionKey } from './topicList';

/** `chat:<id>` inside a project window, `<id>` at the top level: one key for both. */
const tabKey = (id: string) => (id.startsWith('chat:') ? id.slice('chat:'.length) : id);

/** The chats another project's window had open, from its saved layout. */
function savedChatsOf(projectPath: string): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(projectPanesLocalKey(projectPath)) ?? '{}') as { openChatTopicIds?: unknown };
    return Array.isArray(saved.openChatTopicIds) ? saved.openChatTopicIds.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Does this sub-agent's chat live under its parent's row, with no tab of its
 * own? `openHere` are the tabs of the window that asks, by topic or pane id;
 * the top-level tabs, the closed rows and the parent's own project are read
 * here. A row this cannot see (a pin, an unread) only spares the tab.
 */
export function nestsUnderParent(t: Topic | undefined, topics: Record<string, Topic>, openHere: Iterable<string>): boolean {
  if (!t?.subagentOf || holdsProjectRow(t)) return false;
  const { panes, closedStack } = usePaneStore.getState();
  const held = new Set([...openHere].map(tabKey));
  for (const id of Object.keys(panes)) held.add(tabKey(id));
  for (const record of closedStack) held.add(tabKey(record.pane.id));

  const hasRow = (sessionKey: string, seen: ReadonlySet<string>): boolean => {
    const parent = topicBySessionKey(topics, sessionKey);
    // Not a chat in the list: a terminal, whose key is its id, or a chat that is gone.
    if (!parent) return held.has(`terminal:${sessionKey}`);
    if (parent.archived || seen.has(parent.id)) return false;
    // An agent's session is always under the «Agenti» row, its children with it.
    if (agentTopicIds(topics).has(parent.id) || holdsProjectRow(parent) || held.has(parent.id)) return true;
    if (parent.projectPath && savedChatsOf(parent.projectPath).includes(parent.id)) return true;
    return !!parent.subagentOf && hasRow(parent.subagentOf, new Set([...seen, parent.id]));
  };
  return hasRow(t.subagentOf, new Set([t.id]));
}
