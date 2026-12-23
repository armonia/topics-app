/**
 * What a window does with the preferences the server sends it, and what it
 * answers to a test notice.
 *
 * @covers NOTIF-ROUTE-02
 * @covers NOTIF-ROUTE-03
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { NoticeSound } from '../../../../shared/notice-routing';
import { announceBannerOf, createAnnounceLedger } from './announceBanner';
import { playNoticeSound } from './noticeSound';
import { runNoticeTest } from './noticeTest';

const LOW: NoticeSound = { id: 'low', volume: 80, repeat: 3 };
const CLASSIC: NoticeSound = { id: 'classic', volume: 50, repeat: 1 };

function bannerOn(device: 'mac' | 'phone', route?: unknown) {
  const frame = { type: 'attention:updated', live: true, row: { subject: 'topic:t', epoch: 1 }, announce: { title: 'T', body: 'B', tag: 't', url: '/', route } };
  return announceBannerOf(frame, { notificationsEnabled: true, notifyEvenWhenFocused: true, pushSubscribed: false, device }, createAnnounceLedger());
}

describe('the banner', () => {
  test('is drawn on the channels chosen, with the sound chosen', () => {
    const route = { mac: false, phone: true, sound: LOW };
    expect(bannerOn('mac', route)).toBeNull();
    expect(bannerOn('phone', route)?.sound).toEqual(LOW);
    expect(bannerOn('mac', { mac: true, phone: false, sound: null })?.sound).toBeNull();
  });
  test('without preferences keeps the tone it always had', () => {
    expect(bannerOn('mac')?.sound).toEqual(CLASSIC);
  });
  test('an incomplete route never loses the notice', () => {
    for (const route of [{}, { sound: null }, { phone: false }, { mac: undefined }]) expect(bannerOn('mac', route)).not.toBeNull();
    expect(bannerOn('mac', {})?.sound).toEqual(CLASSIC);
    expect(bannerOn('mac', { sound: null })?.sound).toBeNull();
  });
});

describe('the sound', () => {
  const realWindow = globalThis.window;
  afterEach(() => { globalThis.window = realWindow; });

  /** Records what is asked of WebAudio. */
  function fakeAudio() {
    const calls: [string, number, number][] = [];
    const param = (name: string) => ({
      setValueAtTime: (v: number, t: number) => { calls.push([name, v, t]); },
      exponentialRampToValueAtTime: (v: number, t: number) => { calls.push([`${name}>`, v, t]); },
    });
    const oscillators: { onended: (() => void) | null }[] = [];
    let closed = 0;
    class Ctx {
      currentTime = 0;
      destination = {};
      createOscillator() {
        const o = { onended: null, type: '', frequency: param('freq'), connect() {}, start: (t: number) => { calls.push(['start', 0, t]); }, stop: (t: number) => { calls.push(['stop', 0, t]); } };
        oscillators.push(o);
        return o;
      }
      createGain() { return { gain: param('gain'), connect() {} }; }
      close() { closed++; return Promise.resolve(); }
    }
    globalThis.window = { AudioContext: Ctx } as never;
    return { calls, oscillators, closed: () => closed };
  }

  test('the default is the old tone, number by number', () => {
    const audio = fakeAudio();
    expect(playNoticeSound(CLASSIC)).toBe(true);
    expect(audio.calls).toEqual([
      ['freq', 880, 0], ['freq>', 523, 0.18],
      ['gain', 0.0001, 0], ['gain>', 0.18, 0.02], ['gain>', 0.0001, 0.22],
      ['start', 0, 0], ['stop', 0, 0.25],
    ]);
    audio.oscillators[0].onended?.();
    expect(audio.closed()).toBe(1);
  });
  test('plays as many times as asked, closes once at the end, and volume 0 plays nothing', () => {
    const audio = fakeAudio();
    playNoticeSound(LOW);
    expect(audio.calls.filter(([c]) => c === 'start')).toHaveLength(3);
    audio.oscillators[2].onended?.();
    expect(audio.closed()).toBe(1);
    audio.calls.length = 0;
    expect(playNoticeSound({ ...LOW, volume: 0 })).toBe(true);
    expect(audio.calls).toHaveLength(0);
  });
});

describe('a test notice', () => {
  function run(over: Partial<Parameters<typeof runNoticeTest>[1]> = {}, sound: NoticeSound | null = CLASSIC) {
    const done: string[] = [];
    return runNoticeTest(sound, {
      notificationsEnabled: true, notificationsSound: true, focusSilencing: false, bannersAllowed: async () => true,
      show: () => { done.push('banner'); }, play: () => { done.push('sound'); return true; }, ...over,
    }).then((outcome) => ({ ...outcome, done }));
  }
  test('says what really happened on this Mac', async () => {
    expect(await run()).toEqual({ banner: 'delivered', sound: 'delivered', done: ['banner', 'sound'] });
    expect(await run({ bannersAllowed: async () => false })).toEqual({ banner: 'denied', sound: 'delivered', done: ['sound'] });
    expect(await run({ focusSilencing: true })).toEqual({ banner: 'do_not_disturb', sound: 'do_not_disturb', done: [] });
    expect(await run({ notificationsEnabled: false })).toEqual({ banner: 'off', sound: 'off', done: [] });
    expect(await run({ notificationsSound: false })).toEqual({ banner: 'delivered', sound: 'off', done: ['banner'] });
    expect(await run({ play: () => false })).toEqual({ banner: 'delivered', sound: 'failed', done: ['banner'] });
  });
});
