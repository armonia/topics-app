/** The two requests of «delete forever», and what a window drops once a chat is gone. */
import { apiFetch } from './shell/net';
import type { DeletionFiles, DeletionOutcome, DeletionPreview, DeletionRequest } from '../../../shared/delete-chat';

export class DeletionError extends Error {
  readonly code: string | undefined;
  /** Set when the deletion started and stopped half way: what went and what did not. */
  readonly outcome: DeletionOutcome | null;
  constructor(message: string, code?: string, outcome: DeletionOutcome | null = null) {
    super(message);
    this.code = code;
    this.outcome = outcome;
  }
}

async function answer<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string; code?: string } & Partial<DeletionOutcome>) | null;
  if (!res.ok || !body) {
    const outcome = body?.failures ? (body as unknown as DeletionOutcome) : null;
    throw new DeletionError(body?.error ?? `HTTP ${res.status}`, body?.code, outcome);
  }
  return body;
}

const url = (topicId: string) => `/api/topics/${encodeURIComponent(topicId)}/deletion`;

export async function previewDeletion(topicId: string): Promise<DeletionPreview> {
  return answer<DeletionPreview>(await apiFetch(url(topicId)));
}

export async function previewDeletionFiles(topicId: string, token: string): Promise<DeletionFiles> {
  return answer<DeletionFiles>(await apiFetch(`${url(topicId)}/files?token=${encodeURIComponent(token)}`));
}

export async function deleteForever(topicId: string, request: DeletionRequest): Promise<void> {
  // `personGesture` lets a refusal ask for the person's signature. Kept in a variable: a `RequestInit` literal may not name it.
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Topics-Action-Origin': 'interface' },
    body: JSON.stringify(request),
    personGesture: true as const,
  };
  await answer(await apiFetch(url(topicId), init));
}

/** Everything this browser kept under the chat's id or session key: queued messages, drafts, caches. */
export function forgetChatInStorage(storage: Storage, topicId: string, sessionKey: string): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && (key.includes(topicId) || key.includes(sessionKey))) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}
