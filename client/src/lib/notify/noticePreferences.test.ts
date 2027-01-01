/**
 * What a window does with the preferences the server sends it, and what it
 * answers to a test notice.
 *
 * @covers NOTIF-ROUTE-02
 * @covers NOTIF-ROUTE-03
 * @covers NOTIF-ROUTE-05
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { NoticeSound } from '../../../../shared/notice-routing';
import { announceBannerOf, createAnnounceLedger } from './announceBanner';
import { playNoticeSound, previewSamples, stopPreviewedSound } from './noticeSound';
import { noticeSoundSamples } from './noticeSoundSynth';
import { runNoticeTest } from './noticeTest';
import { encodeWav } from './ownSound';

const LOW: NoticeSound = { id: 'beacon', volume: 80, repeat: 3 };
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
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.window = realWindow; globalThis.fetch = realFetch; });

  /** Records what is asked of WebAudio: the samples, the level and when each one starts. */
  function fakeAudio() {
    const played: { samples: Float32Array; at: number }[] = [];
    const sources: { onended: (() => void) | null; buffer: { data: Float32Array } | null }[] = [];
    const gain = { value: 1 };
    let closed = 0;
    class Ctx {
      currentTime = 0;
      destination = {};
      createBuffer(_channels: number, length: number) {
        const data = new Float32Array(length);
        return { data, getChannelData: () => data };
      }
      createBufferSource() {
        const source = { onended: null, buffer: null as { data: Float32Array } | null, connect() {}, start: (at: number) => { played.push({ samples: source.buffer!.data, at }); } };
        sources.push(source);
        return source;
      }
      createGain() { return { gain, connect() {} }; }
      close() { closed++; return Promise.resolve(); }
    }
    globalThis.window = { AudioContext: Ctx } as never;
    return { played, sources, gain, closed: () => closed };
  }
  const peak = (samples: Float32Array) => samples.reduce((top, v) => Math.max(top, Math.abs(v)), 0);

  test('the default is as loud as the tone always was', async () => {
    const audio = fakeAudio();
    expect(await playNoticeSound(CLASSIC)).toBe(true);
    expect(audio.played).toHaveLength(1);
    expect(peak(audio.played[0].samples) * audio.gain.value).toBeCloseTo(0.18, 2);
    audio.sources[0].onended?.();
    expect(audio.closed()).toBe(1);
  });
  test('plays as many times as asked, closes once at the end, and volume 0 plays nothing', async () => {
    const audio = fakeAudio();
    await playNoticeSound(LOW);
    expect(audio.played.map((p) => p.at.toFixed(2))).toEqual(['0.00', '1.68', '3.36']);
    audio.sources[2].onended?.();
    expect(audio.closed()).toBe(1);
    expect(await playNoticeSound({ ...LOW, volume: 0 })).toBe(true);
    expect(audio.played).toHaveLength(3);
  });
  test('a name that left plays the nearest one, an unknown name the usual one', async () => {
    const audio = fakeAudio();
    await playNoticeSound({ ...CLASSIC, id: 'low' as never });
    await playNoticeSound({ ...CLASSIC, id: 'later' as never });
    expect(audio.played.map((p) => p.samples.length)).toEqual([noticeSoundSamples('beacon').length, noticeSoundSamples('classic').length]);
  });
  test('the own sound is asked to the server; when it is gone the usual one plays', async () => {
    const audio = fakeAudio();
    globalThis.fetch = (async () => new Response(encodeWav(new Float32Array(1234).fill(0.1)))) as unknown as typeof fetch;
    expect(await playNoticeSound({ ...CLASSIC, id: 'own' })).toBe(true);
    globalThis.fetch = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
    expect(await playNoticeSound({ ...CLASSIC, id: 'own' })).toBe(true);
    expect(audio.played.map((p) => p.samples.length)).toEqual([1234, noticeSoundSamples('classic').length]);
  });
  test('a sound pressed while another plays takes its place', () => {
    const audio = fakeAudio();
    previewSamples(noticeSoundSamples('glow'), CLASSIC);
    previewSamples(noticeSoundSamples('drop'), CLASSIC);
    expect([audio.played.length, audio.closed()]).toEqual([2, 1]);
    stopPreviewedSound();
    expect(audio.closed()).toBe(2);
  });
});

describe('a test notice', () => {
  function run(over: Partial<Parameters<typeof runNoticeTest>[1]> = {}, sound: NoticeSound | null = CLASSIC) {
    const done: string[] = [];
    return runNoticeTest(sound, {
      notificationsEnabled: true, notificationsSound: true, focusSilencing: false, bannersAllowed: async () => true,
      show: () => { done.push('banner'); }, play: async () => { done.push('sound'); return true; }, ...over,
    }).then((outcome) => ({ ...outcome, done }));
  }
  test('says what really happened on this Mac', async () => {
    expect(await run()).toEqual({ banner: 'delivered', sound: 'delivered', done: ['banner', 'sound'] });
    expect(await run({ bannersAllowed: async () => false })).toEqual({ banner: 'denied', sound: 'delivered', done: ['sound'] });
    expect(await run({ focusSilencing: true })).toEqual({ banner: 'do_not_disturb', sound: 'do_not_disturb', done: [] });
    expect(await run({ notificationsEnabled: false })).toEqual({ banner: 'off', sound: 'off', done: [] });
    expect(await run({ notificationsSound: false })).toEqual({ banner: 'delivered', sound: 'off', done: ['banner'] });
    expect(await run({ play: async () => false })).toEqual({ banner: 'delivered', sound: 'failed', done: ['banner'] });
  });
});
