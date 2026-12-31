/**
 * What a window does with a `notice:ring`: the computer's alone, under the same
 * switches as the first notice, one window of two, never a banner.
 *
 * @covers NOTIF-ROUTE-07
 */
import { describe, expect, test } from 'bun:test';
import { announceBannerOf, createAnnounceLedger, ringSoundOf } from './announceBanner';
import { claimBannerIn, type ClaimStorage } from './messageBannerClaim';

const SOUND = { id: 'beacon', volume: 70, repeat: 2 } as const;
const ring = { type: 'notice:ring', id: 'ada@1000', sound: SOUND };
const ON = { notificationsEnabled: true, notificationsSound: true, device: 'mac' } as const;

describe('a ring in a window', () => {
  test('the computer plays the chosen sound; a phone, or a switch off, plays nothing', () => {
    expect(ringSoundOf(ring, ON)).toEqual(SOUND);
    expect(ringSoundOf(ring, { ...ON, device: 'phone' })).toBeNull();
    expect(ringSoundOf(ring, { ...ON, notificationsEnabled: false })).toBeNull();
    expect(ringSoundOf(ring, { ...ON, notificationsSound: false })).toBeNull();
  });

  test('two windows claim one round: one of them plays, and the next round plays again', () => {
    const data = new Map<string, string>();
    const storage: ClaimStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
    const claim = (id: string, window: string) => claimBannerIn(storage, `notice-ring:${id}`, window, 1_000);
    expect([claim(ring.id, 'main'), claim(ring.id, 'group')]).toEqual([true, false]);
    expect(claim('ada@2000', 'group')).toBe(true);
  });

  test('a ring is no announce: it draws no banner', () => {
    const settings = { notificationsEnabled: true, notifyEvenWhenFocused: true, pushSubscribed: false, device: 'mac' } as const;
    expect(announceBannerOf(ring, settings, createAnnounceLedger())).toBeNull();
  });
});
