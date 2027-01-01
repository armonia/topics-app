/** The waveform of a sound: on its card, in its row and in the picture of the notice. */
import { WAVE_BARS, type Wave } from '../useSoundWaves';

const BAR_STEP = 3;
const WAVE_HEIGHT = 24;

export function WaveBars({ wave, className = 'h-full w-full' }: { wave: Wave; className?: string }) {
  return (
    <svg viewBox={`0 0 ${WAVE_BARS * BAR_STEP} ${WAVE_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true" className={className} fill="currentColor">
      {wave.bars.map((height, i) => {
        // The quietest stretch keeps a dot, so the length of the sound still reads.
        const tall = Math.max(2, height * (WAVE_HEIGHT - 2));
        return <rect key={i} x={i * BAR_STEP} y={(WAVE_HEIGHT - tall) / 2} width={1.8} height={tall} rx={0.9} />;
      })}
    </svg>
  );
}
