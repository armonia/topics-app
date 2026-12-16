/**
 * "Sposta" (card 43ff321b): one request for the chat menu, the sidebar drag and
 * the undo of either. The server decides (`server/lib/chat-move.ts`) and answers
 * with the move that puts the chat back where it was.
 */
import type { Topic } from '../types';
import { request } from './apiBase';

/**
 * Where to put a chat. `parent`: the session key (or topic id) of the chat to
 * nest under, `null` to stand alone. `projectPath`: the project folder, `null`
 * for none. An absent field keeps what the chat has.
 */
export interface ChatDestination {
  parent?: string | null;
  projectPath?: string | null;
}

export interface ChatMoveAnswer {
  topic: Topic;
  undo: ChatDestination;
  changed: boolean;
}

export function moveChatRequest(topicId: string, to: ChatDestination): Promise<ChatMoveAnswer> {
  return request<ChatMoveAnswer>(`/topics/${encodeURIComponent(topicId)}/move`, {
    method: 'POST',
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
    const arr = childrenOf.get(parent) ?? [];
    arr.push(t.sessionKey);
    childrenOf.set(parent, arr);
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

/** What the notice says about a move that went through. */
export function movedSentence(name: string, to: ChatDestination, parentName: string | null, projectName: string | null): string {
  if (to.parent === null && to.projectPath === undefined) return `«${name}» ora è da sola`;
  if (typeof to.parent === 'string') return `«${name}» ora è sotto «${parentName ?? 'la chat'}»`;
  if (to.projectPath) return `«${name}» ora è nel progetto ${projectName ?? to.projectPath}`;
  if (to.projectPath === null) return `«${name}» ora è fuori dai progetti`;
  return `«${name}» è tornata dov'era`;
}
