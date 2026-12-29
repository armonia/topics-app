import type { NoticeSound, NoticeTestOutcome, NoticeType } from '../../../shared/notice-routing';
import { request } from './apiBase';
import type { runNoticeTest } from './notify/noticeTest';

const INTERFACE = { 'X-Topics-Action-Origin': 'interface' };

/** The fields to change; the others stay as they are. */
interface NoticePreferencePatch {
  mac?: boolean;
  phone?: boolean;
  sound?: Partial<NoticeSound> & { on?: boolean; quietHours?: { from: string; to: string; tz?: string | null } | null };
}

/** The person's choice for one type, as the server reads it. */
export type NoticePreferenceView = {
  type: NoticeType;
  mac: boolean;
  phone: boolean;
  sound: NoticeSound & { on: boolean };
};

export const noticesApi = {
  async list(): Promise<{ types: NoticePreferenceView[] }> {
    return request('/notifications/preferences');
  },
  /** The person's choice. Reserved route: once a key is registered the server asks for its signature. */
  async choose(type: NoticeType, patch: NoticePreferencePatch): Promise<NoticePreferenceView> {
    // `personGesture` lets a refusal ask for that signature. Kept in a variable: a `RequestInit` literal may not name it.
    const init = { method: 'PUT', headers: INTERFACE, body: JSON.stringify(patch), personGesture: true as const };
    return request(`/notifications/preferences/${type}`, init);
  },
  /** A real notice of that type. Never asks for a signature. */
  async sendTest(type: NoticeType): Promise<{ type: NoticeType; channels: Record<'mac' | 'phone' | 'sound', NoticeTestOutcome> }> {
    return request('/notifications/test', { method: 'POST', headers: INTERFACE, body: JSON.stringify({ type }) });
  },
  /** What this window did with a test it was asked to show. */
  async answerTest(id: string, outcome: Awaited<ReturnType<typeof runNoticeTest>>): Promise<unknown> {
    return request(`/notifications/test/${id}/answer`, { method: 'POST', headers: INTERFACE, body: JSON.stringify(outcome) });
  },
};
