import { useEffect, useState } from 'react';
import { NOTICE_SAMPLE_RATE, NOTICE_SOUND_IDS } from '../../../../shared/notice-routing';
import { noticeSoundSamples, peaksOf } from '../../lib/notify/noticeSoundSynth';

export const WAVE_BARS = 34;

/** A sound as its card draws it. */
export interface Wave { bars: number[]; seconds: number }

export const waveOf = (samples: Float32Array): Wave => ({ bars: peaksOf(samples, WAVE_BARS), seconds: samples.length / NOTICE_SAMPLE_RATE });

const drawn = new Map<string, Wave>();

/** The waveforms of the generated sounds. One is made per task: all nine at once would hold up the page's first frame. */
export function useSoundWaves(): ReadonlyMap<string, Wave> {
  const [waves, setWaves] = useState<ReadonlyMap<string, Wave>>(() => new Map(drawn));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      const id = NOTICE_SOUND_IDS.find((sound) => !drawn.has(sound));
      // Two readers share the work: the last waveforms may be the other's.
      if (!id) { setWaves(new Map(drawn)); return; }
      drawn.set(id, waveOf(noticeSoundSamples(id)));
      setWaves(new Map(drawn));
      timer = setTimeout(next, 0);
    };
    timer = setTimeout(next, 0);
    return () => clearTimeout(timer);
  }, []);
  return waves;
}
