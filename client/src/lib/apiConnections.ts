import type { ConnectionAnswer, ConnectionRequest, PublicConnection as ConnectionRow } from '../../../shared/connections';
import { apiErrorCode, request } from './apiBase';

export type { ConnectionAnswer, ConnectionRequest, ConnectionRow };

/** A `person_only` refusal: what is missing is the person's signature. */
export function needsSignature(err: unknown): boolean {
  return apiErrorCode(err) === 'person_only';
}

export const connectionsApi = {
  async list(): Promise<ConnectionRow[]> {
    return (await request<{ connections: ConnectionRow[] }>('/connections')).connections;
  },
  /** Adds a row: commands and labels only, never a secret. */
  async add(body: { name: string; kind: ConnectionRow['kind']; checkCommand: string[]; renewCommand: string[]; site?: string; account?: string; usedBy?: string }): Promise<ConnectionRow> {
    return (await request<{ connection: ConnectionRow }>('/connections', { method: 'POST', personGesture: true, headers: { 'X-Topics-Action-Origin': 'interface' }, body: JSON.stringify(body) })).connection;
  },
  async renew(id: string): Promise<ConnectionRow> {
    return (await request<{ connection: ConnectionRow }>(`/connections/${encodeURIComponent(id)}/renew`, { method: 'POST', personGesture: true, headers: { 'X-Topics-Action-Origin': 'interface' } })).connection;
  },
  /** The requests waiting for the person (CONN-05). */
  async requests(): Promise<ConnectionRequest[]> {
    return (await request<{ requests: ConnectionRequest[] }>('/connection-requests')).requests;
  },
  /**
   * The person's answer. Reserved route: the app signs it when the server asks
   * (net shim), a paired phone signs with its passkey, an agent gets 403.
   */
  async answer(id: string, answer: ConnectionAnswer): Promise<{ request: ConnectionRequest; connection: ConnectionRow | null }> {
    return request(`/connection-requests/${encodeURIComponent(id)}/${answer}`, { method: 'POST', personGesture: true, body: '{}', headers: { 'X-Topics-Action-Origin': 'interface' } });
  },
};
