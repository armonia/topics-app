/** @covers NOTIF-ROUTE-06 */
import { describe, expect, test } from 'bun:test';
import { DEFAULT_NOTICE_SOUND, NOTICE_TYPES, type NoticeType } from '../../../../../shared/notice-routing';
import type { NoticePreferenceView } from '../../../lib/apiNotices';
import { isQuietHour, quietView, quietZone, type Preferences } from './quietHours';

const NIGHT = { from: '22:00', to: '08:00', tz: null };
const all = (of: (type: NoticeType) => Partial<NoticePreferenceView['sound']> = () => ({})): Preferences =>
  Object.fromEntries(NOTICE_TYPES.map((type) => [type, { type, mac: true, phone: true, sound: { ...DEFAULT_NOTICE_SOUND, on: true, quietHours: null, ...of(type) } }]));

describe('NOTIF-ROUTE-06: the quiet hours on the page', () => {
  test('NOTIF-ROUTE-06a: nobody has them until they are switched on', () => {
    expect(quietView(all())).toBeNull();
    expect(quietView({})).toBeNull();
  });
  test('NOTIF-ROUTE-06b: who still sounds is every type with a sound and no quiet hours', () => {
    expect(quietView(all((t) => ({ quietHours: t === 'decide' ? null : NIGHT })))?.heard).toEqual(['decide']);
    expect(quietView(all(() => ({ quietHours: NIGHT })))?.heard).toEqual([]);
    expect(quietView(all((t) => ({ on: t !== 'decide', quietHours: t === 'decide' ? null : NIGHT })))?.heard).toEqual([]);
  });
  test('NOTIF-ROUTE-06c: a window that crosses midnight', () => {
    const quiet = Array.from({ length: 24 }, (_, h) => h).filter((h) => isQuietHour(h, '22:00', '08:00'));
    expect(quiet).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 22, 23]);
    expect(isQuietHour(13, '13:00', '15:00')).toBe(true);
    expect(isQuietHour(15, '13:00', '15:00')).toBe(false);
  });
  test('NOTIF-ROUTE-06d: the hours follow the clock of the device', () => {
    expect(quietZone('http://localhost:3333', 'Asia/Tokyo')).toBeNull();
    expect(quietZone('tauri://localhost', 'Asia/Tokyo')).toBeNull();
    expect(quietZone('https://topics.example', 'Asia/Tokyo')).toBe('Asia/Tokyo');
  });
});
