/**
 * A file of the person's own: what is taken, what is refused and why, and the
 * shape it travels in.
 *
 * @covers NOTIF-ROUTE-05
 */
import { describe, expect, test } from 'bun:test';
import { NOTICE_SAMPLE_RATE } from '../../../../shared/notice-routing';
import { decodeWav, encodeWav, OWN_FILE_MAX_BYTES, readOwnSound } from './ownSound';

const tone = (seconds: number) => Float32Array.from({ length: Math.round(seconds * NOTICE_SAMPLE_RATE) }, (_, i) => 0.3 * Math.sin(i / 20));
const file = (name: string, bytes = 10) => new File([new Uint8Array(bytes)], name, { type: 'audio/mpeg' });
const decoded = (seconds: number, ...channels: Float32Array[]) => async () => ({ duration: seconds, channels: channels.length ? channels : [tone(seconds)] });

describe('NOTIF-ROUTE-05: a file of the person', () => {
  test('is taken up to five seconds, with the padding of an encoder cut off', async () => {
    const read = await readOwnSound(file('My bell.mp3'), decoded(5.05));
    if ('problem' in read) throw new Error(read.problem);
    expect([read.name, read.samples.length]).toEqual(['My bell', 5 * NOTICE_SAMPLE_RATE]);
  });

  test('is refused with its own reason', async () => {
    expect(await readOwnSound(file('song.mp3'), decoded(6))).toEqual({ problem: 'long' });
    expect(await readOwnSound(file('song.wav', OWN_FILE_MAX_BYTES + 1), decoded(1))).toEqual({ problem: 'heavy' });
    expect(await readOwnSound(file('photo.mp3'), async () => { throw new Error('not audio'); })).toEqual({ problem: 'unreadable' });
    expect(await readOwnSound(file('empty.wav'), decoded(1, new Float32Array(NOTICE_SAMPLE_RATE)))).toEqual({ problem: 'silent' });
  });

  test('keeps both channels, as one', async () => {
    const left = tone(1), silent = new Float32Array(left.length);
    const read = await readOwnSound(file('stereo.wav'), decoded(1, silent, left));
    expect('samples' in read && read.samples.some((v) => Math.abs(v) > 0.1)).toBe(true);
  });

  test('a name that is only an extension still has a name', async () => {
    const read = await readOwnSound(file('.mp3'), decoded(1));
    expect('name' in read && read.name).toBe('audio/mpeg');
  });

  test('travels as a WAV and comes back the same', () => {
    const samples = tone(0.1);
    const back = decodeWav(encodeWav(samples).buffer)!;
    expect(back).toHaveLength(samples.length);
    expect(Math.max(...back.map((v, i) => Math.abs(v - samples[i])))).toBeLessThan(0.0001);
    expect(decodeWav(new ArrayBuffer(44))).toBeNull();
  });
});
