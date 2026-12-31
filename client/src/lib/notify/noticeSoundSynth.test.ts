/**
 * The nine generated sounds: equally loud to the ear, never near the limit, the
 * same every time. No audio is played: the samples are measured.
 *
 * @covers NOTIF-ROUTE-04
 */
import { describe, expect, test } from 'bun:test';
import { NOTICE_SAMPLE_RATE, NOTICE_SOUND_IDS } from '../../../../shared/notice-routing';
import { level, noticeSoundSamples, PEAK_LIMIT, peaksOf } from './noticeSoundSynth';

type FilterStage = { b: [number, number, number]; a: [number, number] };

/** The two filters of ITU-R BS.1770 («K-weighting»), at the sounds' own rate. */
function kWeighting(): FilterStage[] {
  const shelfK = Math.tan(Math.PI * 1681.974450955533 / NOTICE_SAMPLE_RATE), shelfQ = 0.7071752369554196;
  const high = 10 ** (3.999843853973347 / 20), mid = high ** 0.4996667741545416;
  const s0 = 1 + shelfK / shelfQ + shelfK ** 2;
  const cutK = Math.tan(Math.PI * 38.13547087602444 / NOTICE_SAMPLE_RATE), cutQ = 0.5003270373238773;
  const c0 = 1 + cutK / cutQ + cutK ** 2;
  return [
    {
      b: [(high + mid * shelfK / shelfQ + shelfK ** 2) / s0, 2 * (shelfK ** 2 - high) / s0, (high - mid * shelfK / shelfQ + shelfK ** 2) / s0],
      a: [2 * (shelfK ** 2 - 1) / s0, (1 - shelfK / shelfQ + shelfK ** 2) / s0],
    },
    { b: [1, -2, 1], a: [2 * (cutK ** 2 - 1) / c0, (1 - cutK / cutQ + cutK ** 2) / c0] },
  ];
}

/** The loudest 400 ms, in LUFS: EBU R128's momentary loudness. */
function loudness(samples: Float32Array): number {
  const window = Math.round(0.4 * NOTICE_SAMPLE_RATE);
  // Room after the end, so a sound shorter than the window is measured whole.
  let x = [...samples, ...new Array<number>(window).fill(0)];
  for (const { b, a } of kWeighting()) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    x = x.map((v) => {
      const y = b[0] * v + b[1] * x1 + b[2] * x2 - a[0] * y1 - a[1] * y2;
      [x2, x1, y2, y1] = [x1, v, y1, y];
      return y;
    });
  }
  let sum = 0, top = 0;
  x.forEach((v, i) => {
    sum += v * v - (i >= window ? x[i - window] ** 2 : 0);
    top = Math.max(top, sum / window);
  });
  return -0.691 + 10 * Math.log10(top);
}

const peak = (samples: Float32Array) => samples.reduce((top, v) => Math.max(top, Math.abs(v)), 0);

describe('NOTIF-ROUTE-04: the nine sounds', () => {
  test('are nine, finite, start and end in silence, and peak under 0.7', () => {
    expect(NOTICE_SOUND_IDS).toHaveLength(9);
    for (const id of NOTICE_SOUND_IDS) {
      const samples = noticeSoundSamples(id);
      expect(samples.every(Number.isFinite), id).toBe(true);
      expect(peak(samples), id).toBeLessThan(0.7);
      expect(peak(samples), id).toBeGreaterThan(0.1);
      expect(Math.max(Math.abs(samples[0]), Math.abs(samples[samples.length - 1])), id).toBeLessThan(0.001);
    }
  });

  test('are as loud as each other, within 1 dB', () => {
    const measured = NOTICE_SOUND_IDS.map((id) => loudness(noticeSoundSamples(id)));
    expect(Math.max(...measured) - Math.min(...measured), measured.map((l) => l.toFixed(1)).join(' ')).toBeLessThan(1);
  });

  test('a file of any level comes to the same place, and silence stays silence', () => {
    const quiet = level(noticeSoundSamples('wood').map((v) => v * 0.01));
    const loud = level(noticeSoundSamples('wood').map((v) => v * 3));
    expect(peak(quiet)).toBeCloseTo(peak(loud), 3);
    // One spike: the peak limit holds, whatever the loudness asks.
    const spike = new Float32Array(NOTICE_SAMPLE_RATE);
    spike[100] = 0.2;
    expect(peak(level(spike))).toBeCloseTo(PEAK_LIMIT, 5);
    expect(peak(level(new Float32Array(100)))).toBe(0);
  });

  test('the drawn waveform is the sound: the highest bar is its loudest stretch', () => {
    const bars = peaksOf(noticeSoundSamples('beacon'), 34);
    expect(bars).toHaveLength(34);
    expect(Math.max(...bars)).toBe(1);
    // Two calls: the second starts at 0.62 s of 1.5, and is higher than what comes just before it.
    const second = Math.floor(0.62 / 1.5 * 34);
    expect(Math.max(...bars.slice(second, second + 4))).toBeGreaterThan(bars[second - 1]);
  });
});
