import { request } from './apiBase';

/** The rule that keeps agent commands out of protected folders. Turning it off is the person's. */
export const commandGuardApi = {
  async get(): Promise<boolean> {
    return (await request<{ enabled: boolean }>('/command-guard')).enabled;
  },
  async set(enabled: boolean): Promise<void> {
    await request('/command-guard', { method: 'PUT', personGesture: true, headers: { 'X-Topics-Action-Origin': 'interface' }, body: JSON.stringify({ enabled }) });
  },
};
