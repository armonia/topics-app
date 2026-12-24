/**
 * The app's write of a hub project's settings. They hold the weekly caps, so
 * the server takes the write from the person only: the mark says it is their
 * click, and `personGesture` lets the shell sign it when a key is registered.
 */
import { apiFetch } from './shell/net';

export type HubSettingsOutcome = { ok: true } | { ok: false; personOnly: boolean; why: string };

export async function writeHubProjectSettings(body: string): Promise<HubSettingsOutcome> {
  try {
    const res = await apiFetch('/api/hub/project-settings', {
      method: 'POST', personGesture: true,
      headers: { 'content-type': 'application/json', 'X-Topics-Action-Origin': 'interface' },
      body,
    });
    if (res.ok) return { ok: true };
    const answer = (await res.json().catch(() => null)) as { code?: unknown; error?: unknown } | null;
    return { ok: false, personOnly: answer?.code === 'person_only', why: typeof answer?.error === 'string' ? answer.error : `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, personOnly: false, why: e instanceof Error ? e.message : String(e) };
  }
}
