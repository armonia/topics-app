import { request } from './apiBase';
import type { DiskSpaceState } from '../../../shared/disk-map';

/** What takes disk space: the saved map of each machine and the entries that can be freed. */
export const diskApi = {
  read: () => request<DiskSpaceState>('/disk-space'),
  measure: () => request<DiskSpaceState>('/disk-space/measure', { method: 'POST' }),
  stop: () => request<DiskSpaceState>('/disk-space/measure/stop', { method: 'POST' }),
  /** Signed by the person: the shell asks for it on the server's 403. */
  clear: (id: string) => request<DiskSpaceState>(`/disk-space/entries/${encodeURIComponent(id)}/clear`, { method: 'POST' }),
};
