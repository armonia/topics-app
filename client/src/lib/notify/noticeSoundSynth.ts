/**
 * THE NINE SOUNDS OF THE NOTICES, GENERATED (NOTIF-ROUTE-04).
 *
 * Each one is a function that fills samples: no file to ship, nobody else's
 * rights, and the waveform the page draws is the one that is heard. They are
 * equally loud, so picking another one never makes a notice shout.
 */
import { NOTICE_SAMPLE_RATE, type NoticeSoundId } from '../../../../shared/notice-routing';

const RATE = NOTICE_SAMPLE_RATE;
const TURN = 2 * Math.PI;
export type GeneratedSound = Exclude<NoticeSoundId, 'own'>;

/** Adds a voice from `at` seconds on; `voice` gets the seconds since its own start. */
type Add = (at: number, voice: (t: number) => number) => void;
/** One harmonic: multiple of the note, level, seconds it takes to fade. */
type Partial = readonly [multiple: number, level: number, fade: number];

interface Recipe {
  seconds: number;
  /** Evens out the loudness the ear hears: measured as EBU R128 momentary, -21 LUFS for all nine. */
  trim: number;
  fill: (add: Add, noise: () => number) => void;
}

function note(add: Add, at: number, hz: number, partials: readonly Partial[], attack: number): void {
  add(at, (t) => {
    let sum = 0;
    for (const [multiple, level, fade] of partials) sum += level * Math.sin(TURN * hz * multiple * t) * Math.exp(-t / fade);
    return Math.min(1, t / attack) * sum;
  });
}

function glide(add: Add, at: number, from: number, to: number, seconds: number, fade: number, level: number): void {
  let phase = 0;
  add(at, (t) => {
    phase += TURN * from * Math.pow(to / from, Math.min(1, t / seconds)) / RATE;
    return level * Math.min(1, t / 0.003) * Math.sin(phase) * Math.exp(-t / fade);
  });
}

/** A plucked string (Karplus-Strong): a burst of noise going round a delay line. */
function pluck(add: Add, at: number, hz: number, level: number, noise: () => number): void {
  const size = Math.round(RATE / hz);
  const line = new Float32Array(size).map(noise);
  for (let pass = 0; pass < 3; pass++) for (let i = 0; i < size; i++) line[i] = (line[i] + line[(i + 1) % size]) / 2;
  const mean = line.reduce((sum, v) => sum + v, 0) / size;
  for (let i = 0; i < size; i++) line[i] -= mean;
  let head = 0;
  let smooth = 0;
  add(at, (t) => {
    const next = (head + 1) % size;
    const out = line[head];
    line[head] = 0.4975 * (line[head] + line[next]);
    head = next;
    smooth += 0.5 * (out - smooth);
    return level * smooth * 2.2 * Math.min(1, t / 0.002);
  });
}

const RECIPES: Record<GeneratedSound, Recipe> = {
  glow: {
    seconds: 1.35, trim: 0.68,
    fill: (add) => {
      const bell: Partial[] = [[1, 1, 0.42], [2.01, 0.35, 0.24], [2.76, 0.18, 0.12], [5.4, 0.06, 0.05]];
      note(add, 0, 659.25, bell, 0.008);
      note(add, 0.16, 987.77, bell.map(([m, l, f]) => [m, l * 0.8, f] as const), 0.008);
    },
  },
  drop: {
    seconds: 0.5, trim: 1.26,
    fill: (add) => {
      glide(add, 0, 430, 1040, 0.055, 0.075, 1);
      glide(add, 0.15, 520, 1180, 0.05, 0.06, 0.38);
    },
  },
  wood: {
    seconds: 0.6, trim: 0.91,
    fill: (add) => {
      const bar: Partial[] = [[1, 1, 0.12], [3.93, 0.28, 0.035], [9.2, 0.08, 0.012]];
      note(add, 0, 392, bar, 0.002);
      note(add, 0.13, 587.33, bar, 0.002);
    },
  },
  chime: {
    seconds: 0.95, trim: 0.63,
    fill: (add) => {
      const comb: Partial[] = [[1, 1, 0.2], [3, 0.16, 0.07], [5.1, 0.05, 0.03]];
      [1046.5, 1318.5, 1568].forEach((hz, i) => note(add, i * 0.11, hz, comb, 0.002));
    },
  },
  string: {
    seconds: 1.1, trim: 0.79,
    fill: (add, noise) => {
      pluck(add, 0, 329.63, 1, noise);
      pluck(add, 0.012, 493.88, 0.55, noise);
    },
  },
  breath: {
    seconds: 0.75, trim: 0.78,
    // Noise through a band that climbs, softened twice, with a faint note inside.
    fill: (add, noise) => {
      let low = 0, band = 0, once = 0, twice = 0;
      add(0, (t) => {
        const x = t / 0.75;
        const swell = Math.pow(Math.sin(Math.PI * Math.pow(x, 0.6)), 2);
        const tune = 2 * Math.sin(Math.PI * (420 + 700 * x) / RATE);
        band += tune * (noise() - low - 0.35 * band);
        low += tune * band;
        once += 0.12 * (band - once);
        twice += 0.12 * (once - twice);
        return swell * (twice * 0.9 + 0.05 * Math.sin(TURN * 523.25 * t));
      });
    },
  },
  beacon: {
    seconds: 1.5, trim: 1.07,
    fill: (add) => {
      for (const [at, level] of [[0, 1], [0.62, 0.5]]) {
        for (const [hz, part] of [[220, 0.9], [277.18, 0.6], [440, 0.28], [660, 0.1]]) {
          add(at, (t) => level * part * Math.min(1, t / 0.05) * Math.exp(-t / 0.26) * (1 + 0.18 * Math.sin(TURN * 5 * t)) * Math.sin(TURN * hz * t));
        }
      }
    },
  },
  steps: {
    seconds: 0.34, trim: 1.22,
    fill: (add, noise) => {
      for (const [at, level] of [[0, 1], [0.135, 0.8]]) {
        glide(add, at, 250, 130, 0.04, 0.045, level);
        let dull = 0;
        add(at, (t) => {
          dull += 0.09 * (noise() - dull);
          return level * 0.7 * dull * Math.min(1, t / 0.0015) * Math.exp(-t / 0.012);
        });
      }
    },
  },
  classic: {
    seconds: 0.26, trim: 1.48,
    // The tone Topics always had: 880 Hz sliding to 523, with the same envelope.
    fill: (add) => {
      let phase = 0;
      add(0, (t) => {
        phase += TURN * 880 * Math.pow(523 / 880, Math.min(1, t / 0.18)) / RATE;
        const level = t < 0.02 ? 0.0001 * Math.pow(1800, t / 0.02) : 0.18 * Math.pow(0.0001 / 0.18, Math.min(1, (t - 0.02) / 0.2));
        return level * Math.sin(phase);
      });
    },
  },
};

const LOUDNESS = 0.16;
export const PEAK_LIMIT = 0.7;

/** Brings samples to the one loudness: that of their strongest 60 ms, never above the peak limit. In place. */
export function level(samples: Float32Array, trim = 1): Float32Array {
  const window = Math.floor(0.06 * RATE);
  let sum = 0, strongest = 0, peak = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] ** 2 - (i >= window ? samples[i - window] ** 2 : 0);
    strongest = Math.max(strongest, sum / window);
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  if (peak === 0) return samples;
  const gain = Math.min(LOUDNESS * trim / Math.sqrt(strongest), PEAK_LIMIT / peak);
  for (let i = 0; i < samples.length; i++) samples[i] *= gain;
  return samples;
}

const made = new Map<GeneratedSound, Float32Array>();

/** The samples of a generated sound, mono at `NOTICE_SAMPLE_RATE`: the same ones every time. */
export function noticeSoundSamples(id: GeneratedSound): Float32Array {
  const known = made.get(id);
  if (known) return known;
  const { seconds, trim, fill } = RECIPES[id];
  const samples = new Float32Array(Math.floor(seconds * RATE));
  // Seeded: a sound is the same in every window and in every picture of it.
  let seed = 7;
  const noise = () => (seed = (seed * 16807) % 2147483647) / 1073741823.5 - 1;
  fill((at, voice) => {
    const start = Math.floor(at * RATE);
    for (let i = start; i < samples.length; i++) samples[i] += voice((i - start) / RATE);
  }, noise);
  // The last 20 ms go to zero: a cut wave clicks.
  const tail = Math.floor(0.02 * RATE);
  for (let i = 0; i < tail; i++) samples[samples.length - 1 - i] *= i / tail;
  level(samples, trim);
  made.set(id, samples);
  return samples;
}

/** The highest point of each of `bars` equal stretches, from 0 to 1: the waveform as it is drawn. */
export function peaksOf(samples: Float32Array, bars: number): number[] {
  const step = samples.length / bars;
  const peaks = Array.from({ length: bars }, (_, i) => {
    let top = 0;
    for (let j = Math.floor(i * step); j < Math.min(samples.length, (i + 1) * step); j++) top = Math.max(top, Math.abs(samples[j]));
    return top;
  });
  const highest = Math.max(...peaks) || 1;
  return peaks.map((p) => p / highest);
}
