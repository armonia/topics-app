/** The two requests of «delete forever», and what a window drops once a chat is gone. */
import { apiFetch } from './shell/net';
import type { DeletionFailure, DeletionPreview, DeletionRequest } from '../../../shared/delete-chat';

export class DeletionError extends Error {
  readonly failures: DeletionFailure[];
  constructor(message: string, failures: DeletionFailure[] = []) {
    super(message);
    this.failures = failures;
  }
}

async function answer<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string; failures?: DeletionFailure[] }) | null;
  if (!res.ok || !body) throw new DeletionError(body?.error ?? `HTTP ${res.status}`, body?.failures);
  return body;
}

const url = (topicId: string) => `/api/topics/${encodeURIComponent(topicId)}/deletion`;

export async function previewDeletion(topicId: string): Promise<DeletionPreview> {
  return answer<DeletionPreview>(await apiFetch(url(topicId)));
}

export async function deleteForever(topicId: string, request: DeletionRequest): Promise<void> {
  await answer(await apiFetch(url(topicId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  }));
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
