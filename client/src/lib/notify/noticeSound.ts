import { DEFAULT_NOTICE_SOUND, NOTICE_SAMPLE_RATE, OWN_SOUND_ID, noticeSoundIdOf, type NoticeSound, type NoticeSoundId } from '../../../../shared/notice-routing';
import { noticesApi } from '../apiNotices';
import { noticeSoundSamples, type GeneratedSound } from './noticeSoundSynth';
import { decodeWav } from './ownSound';

/** At volume 50 `classic` peaks at 0.18, as the tone always did: discreet even on a loud system. */
const FULL_GAIN = 0.53;
const PAUSE_S = 0.18;

/** The samples of a sound. The person's own is asked to the server each time: another window may have changed it. */
async function samplesOf(id: NoticeSoundId): Promise<Float32Array> {
  if (id === OWN_SOUND_ID) {
    const own = await noticesApi.ownSound().then(decodeWav, () => null);
    // Gone or unreachable: the usual sound, not silence.
    return own ?? noticeSoundSamples(DEFAULT_NOTICE_SOUND.id as GeneratedSound);
  }
  return noticeSoundSamples(id);
}

/** Plays a notice's sound with WebAudio. False when it could not start; it never throws. */
export async function playNoticeSound(sound: NoticeSound): Promise<boolean> {
  if (sound.volume <= 0) return true;
  // A sound of a newer server: the usual one, not silence.
  const samples = await samplesOf(noticeSoundIdOf(sound.id) ?? DEFAULT_NOTICE_SOUND.id);
  return playSamples(samples, sound) !== null;
}

let stopPreview: (() => void) | null = null;

/** The sound a person just pressed: at once, and in place of the one still playing. */
export function previewSamples(samples: Float32Array, how: Pick<NoticeSound, 'volume' | 'repeat'>): void {
  stopPreview?.();
  stopPreview = playSamples(samples, how);
}

export function stopPreviewedSound(): void {
  stopPreview?.();
  stopPreview = null;
}

/** Returns what stops it, or null when it could not start. */
function playSamples(samples: Float32Array, { volume, repeat }: Pick<NoticeSound, 'volume' | 'repeat'>): (() => void) | null {
  try {
    const Ctx: typeof AudioContext | undefined =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx();
    const buffer = ctx.createBuffer(1, samples.length, NOTICE_SAMPLE_RATE);
    buffer.getChannelData(0).set(samples);
    const gain = ctx.createGain();
    gain.gain.value = FULL_GAIN * volume / 100;
    gain.connect(ctx.destination);
    const each = samples.length / NOTICE_SAMPLE_RATE + PAUSE_S;
    let last: AudioBufferSourceNode | null = null;
    for (let i = 0; i < repeat; i++) {
      last = ctx.createBufferSource();
      last.buffer = buffer;
      last.connect(gain);
      last.start(ctx.currentTime + i * each);
    }

    // Closed exactly once. `onended` never fires when the context stays
    // `suspended` (autoplay policy, no audio device), and an unclosed context
    // keeps a live render thread in WebKit forever: the timer is the backstop.
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      clearTimeout(fallback);
      ctx.close().catch(() => {});
    };
    const fallback = setTimeout(close, 1000 + repeat * each * 1000);
    if (last) last.onended = close;
    return close;
  } catch {
    return null;
  }
}
