import type { ConnectionRow } from '../../../shared/connections';
import { request } from './apiBase';

export type { ConnectionRow };

export const connectionsApi = {
  async list(): Promise<ConnectionRow[]> {
    return (await request<{ connections: ConnectionRow[] }>('/connections')).connections;
  },
  async renew(id: string): Promise<ConnectionRow> {
    return (await request<{ connection: ConnectionRow }>(`/connections/${encodeURIComponent(id)}/renew`, { method: 'POST' })).connection;
  },
};
