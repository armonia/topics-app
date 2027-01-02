import { request } from './apiBase';
import type { RemovedFolderInside, RemovedFoldersPayload, RestoredFolder } from '../../../shared/removed-folders';

const at = (id: string, what: string) => `/removed-folders/${encodeURIComponent(id)}/${what}`;

/** Topics' own Trash: the owner's alone, the list and every way out of it. */
export const removedFoldersApi = {
  list: () => request<RemovedFoldersPayload>('/removed-folders'),
  /** Puts an entry back where it was; a refusal carries the server's reason in `message`. */
  restore: (id: string) => request<RestoredFolder>(at(id, 'restore'), { method: 'POST' }),
  /** What an entry holds that exists nowhere else, to be read before deleting it. */
  inside: (id: string) => request<RemovedFolderInside>(at(id, 'inside')),
  /** Deletes it for good: a person's gesture, and the server takes it signed or not at all. */
  delete: (id: string) => request<{ ok: true }>(at(id, 'delete'), {
    method: 'POST', personGesture: true, headers: { 'X-Topics-Action-Origin': 'interface' },
  }),
};
