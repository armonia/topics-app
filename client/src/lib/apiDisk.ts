import { request } from './apiBase';
import type { DiskMachines, DiskSpaceState } from '../../../shared/disk-map';

/** What takes disk space: the saved map of each machine and the entries that can be freed. */
export const diskApi = {
  read: () => request<DiskSpaceState>('/disk-space'),
  machines: () => request<DiskMachines>('/disk-space/machines'),
  /** The folders of this computer and the weight of the entries. */
  measure: () => Promise.all([
    request<DiskSpaceState>('/disk-space/measure', { method: 'POST' }),
    request<DiskMachines>('/disk-space/map/measure', { method: 'POST' }),
  ]),
  stop: () => request<DiskMachines>('/disk-space/map/stop', { method: 'POST' }),
  /** Signed by the person: the shell asks for it on the server's 403. */
  clear: (id: string) => request<DiskSpaceState>(`/disk-space/entries/${encodeURIComponent(id)}/clear`, { method: 'POST' }),
};
