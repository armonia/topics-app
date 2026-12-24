/**
 * Moving a chat (card 43ff321b): one request for the chat menu, the sidebar drag and
 * the undo of either. The server decides (`server/lib/chat-move.ts`) and answers
 * with the move that puts the chat back where it was.
 */
import type { Topic } from '../types';
import { request } from './apiBase';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export type { ChatDestination } from '../../../shared/chat-move';
import type { ChatDestination } from '../../../shared/chat-move';

export interface ChatMoveAnswer {
  topic: Topic;
  undo: ChatDestination;
  changed: boolean;
}

export function moveChatRequest(topicId: string, to: ChatDestination): Promise<ChatMoveAnswer> {
  return request<ChatMoveAnswer>(`/topics/${encodeURIComponent(topicId)}/move`, {
    method: 'POST',
    personGesture: true,
    // A person's gesture: the server refuses an agent credential the same move.
    headers: { 'X-Topics-Action-Origin': 'interface' },
    body: JSON.stringify(to),
  });
}

/** The chat and every chat nested below it, by session key: none of them can be its new parent. */
export function chatsBelow(topics: Record<string, Pick<Topic, 'sessionKey' | 'subagentOf' | 'adoptedBy'>>, rootKey: string): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const t of Object.values(topics)) {
    const parent = t.subagentOf ?? t.adoptedBy;
    if (!parent) continue;
    const children = childrenOf.get(parent) ?? [];
    children.push(t.sessionKey);
    childrenOf.set(parent, children);
  }
  const out = new Set<string>([rootKey]);
  const stack = [rootKey];
  while (stack.length) {
    for (const k of childrenOf.get(stack.pop()!) ?? []) {
      if (out.has(k)) continue;
      out.add(k);
      stack.push(k);
    }
  }
  return out;
}

/** What the notice says about a move that went through, in the language `tr` speaks. */
export function movedSentence(tr: Translate, name: string, to: ChatDestination, parentName: string | null, projectName: string | null): string {
  if (to.parent === null && to.projectPath === undefined) return tr('chatMove.notice.alone', { name });
  if (typeof to.parent === 'string') return tr('chatMove.notice.under', { name, parent: parentName ?? tr('chatMove.notice.theChat') });
  if (to.projectPath) return tr('chatMove.notice.inProject', { name, project: projectName ?? to.projectPath });
  if (to.projectPath === null) return tr('chatMove.notice.outOfProjects', { name });
  return tr('chatMove.notice.back', { name });
}

const grantPath = (sessionKey: string) => `/sessions/${encodeURIComponent(sessionKey)}/move-grant`;

/** Whether a person let this chat's agent move chats that are not its own. */
export async function getMoveGrant(sessionKey: string): Promise<boolean> {
  return (await request<{ granted: boolean }>(grantPath(sessionKey))).granted;
}

export async function setMoveGrant(sessionKey: string, granted: boolean): Promise<void> {
  await request(grantPath(sessionKey), {
    method: 'PUT',
    personGesture: true,
    // A person's gesture: the server refuses an agent credential this grant.
    headers: { 'X-Topics-Action-Origin': 'interface' },
    body: JSON.stringify({ granted }),
  });
}
