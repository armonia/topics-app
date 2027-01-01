import { request } from './apiBase';
import type { runNoticeTest } from './notify/noticeTest';

/** What this window did with a test it was asked to show. Apart from `apiNotices`, which travels with the Settings page. */
export async function answerNoticeTest(id: string, outcome: Awaited<ReturnType<typeof runNoticeTest>>): Promise<unknown> {
  return request(`/notifications/test/${id}/answer`, { method: 'POST', headers: { 'X-Topics-Action-Origin': 'interface' }, body: JSON.stringify(outcome) });
}
