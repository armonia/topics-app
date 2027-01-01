import type { NoticeDeviceChannel, NoticeSound, NoticeTestOutcome, NoticeType, DecideAgainMinutes } from '../../../shared/notice-routing';
import { ApiError, API_BASE, request } from './apiBase';
import { announceSaved } from './settingSaved';
import type { runNoticeTest } from './notify/noticeTest';
import { apiFetch } from './shell/net';

const INTERFACE = { 'X-Topics-Action-Origin': 'interface' };

/** A write of the person's choices that landed: said, so a list of them reads again. */
async function written<T>(answer: Promise<T>): Promise<T> {
  const kept = await answer;
  announceSaved('notices');
  return kept;
}

/** The fields to change; the others stay as they are. */
export interface NoticePreferencePatch {
  mac?: boolean;
  phone?: boolean;
  sound?: Partial<NoticeSound> & { on?: boolean; quietHours?: { from: string; to: string; tz?: string | null } | null; againMin?: DecideAgainMinutes | null };
}

/** The person's choice for one type, as the server reads it. */
export type NoticePreferenceView = {
  type: NoticeType;
  mac: boolean;
  phone: boolean;
  sound: NoticeSound & { on: boolean; quietHours?: { from: string; to: string; tz?: string | null } | null; againMin?: DecideAgainMinutes | null };
};

/** Every type, and the name of the person's own sound when there is one. */
export interface NoticePreferencesView { types: NoticePreferenceView[]; ownSound?: string | null }

export const noticesApi = {
  async list(): Promise<NoticePreferencesView> {
    return request('/notifications/preferences');
  },
  /** The person's own sound: the WAV they gave. */
  async ownSound(): Promise<ArrayBuffer> {
    const response = await apiFetch(`${API_BASE}/notifications/own-sound`, { credentials: 'same-origin' });
    if (!response.ok) throw new ApiError(response.status, response.statusText);
    return response.arrayBuffer();
  },
  /** Keeps the person's own sound and gives it to `type`, in one write: one signature at most. */
  async keepOwnSound(type: NoticeType, name: string, wav: Uint8Array): Promise<NoticePreferencesView> {
    let binary = '';
    for (const byte of wav) binary += String.fromCharCode(byte);
    const init = { method: 'PUT', headers: INTERFACE, body: JSON.stringify({ type, name, wav: btoa(binary) }), personGesture: true as const };
    return written(request('/notifications/own-sound', init));
  },
  /** The person's choice. Reserved route: once a key is registered the server asks for its signature. */
  async choose(type: NoticeType, patch: NoticePreferencePatch): Promise<NoticePreferenceView> {
    // `personGesture` lets a refusal ask for that signature. Kept in a variable: a `RequestInit` literal may not name it.
    const init = { method: 'PUT', headers: INTERFACE, body: JSON.stringify(patch), personGesture: true as const };
    return written(request(`/notifications/preferences/${type}`, init));
  },
  /** The same change to several types, in one write: one signature at most. */
  async chooseMany(types: readonly NoticeType[], patch: NoticePreferencePatch): Promise<NoticePreferencesView> {
    const init = { method: 'PUT', headers: INTERFACE, body: JSON.stringify({ types, patch }), personGesture: true as const };
    return written(request('/notifications/preferences', init));
  },
  /** A change of its own for each type, still in one write. */
  async chooseEach(changes: Partial<Record<NoticeType, NoticePreferencePatch>>): Promise<NoticePreferencesView> {
    const init = { method: 'PUT', headers: INTERFACE, body: JSON.stringify({ changes }), personGesture: true as const };
    return written(request('/notifications/preferences', init));
  },
  /** A real notice of that type, on one kind of device of the person's own. Never asks for a signature. */
  async sendTest(type: NoticeType, channel: NoticeDeviceChannel): Promise<{ type: NoticeType; channels: Record<'mac' | 'phone' | 'sound', NoticeTestOutcome> }> {
    return request('/notifications/test', { method: 'POST', headers: INTERFACE, body: JSON.stringify({ type, channel }) });
  },
  /** What this window did with a test it was asked to show. */
  async answerTest(id: string, outcome: Awaited<ReturnType<typeof runNoticeTest>>): Promise<unknown> {
    return request(`/notifications/test/${id}/answer`, { method: 'POST', headers: INTERFACE, body: JSON.stringify(outcome) });
  },
};
