import { DEFAULT_NOTICE_SOUND, NOTICE_SOUNDS, type NoticeSound } from '../../../../shared/notice-routing';

/** Peak gain at volume 100. Volume 50 is the 0.18 the tone always had: discreet even on a loud system. */
const PEAK_GAIN = 0.36;
const PAUSE_S = 0.18;
const SILENCE = 0.0001;

/**
 * Plays a notice's sound with WebAudio (no asset to bundle, and a gesture has
 * already unlocked audio by the time an agent answers). False when it could
 * not start; it never throws.
 */
export function playNoticeSound(sound: NoticeSound): boolean {
  // A sound of a newer server: the usual one, not silence.
  const tone = NOTICE_SOUNDS[sound.id] ?? NOTICE_SOUNDS[DEFAULT_NOTICE_SOUND.id];
  const peak = PEAK_GAIN * sound.volume / 100;
  if (peak <= SILENCE) return true;
  try {
    const Ctx: typeof AudioContext | undefined =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return false;
    const ctx = new Ctx();
    let last: OscillatorNode | null = null;
    for (let i = 0; i < sound.repeat; i++) {
      const at = ctx.currentTime + i * (tone.length + PAUSE_S);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = 'sine';
      osc.frequency.setValueAtTime(tone.from, at);
      osc.frequency.exponentialRampToValueAtTime(tone.to, at + tone.glide);
      gain.gain.setValueAtTime(SILENCE, at);
      gain.gain.exponentialRampToValueAtTime(peak, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(SILENCE, at + tone.length);
      osc.start(at);
      osc.stop(at + tone.length + 0.03);
      last = osc;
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
    const fallback = setTimeout(close, 1000 + sound.repeat * (tone.length + PAUSE_S) * 1000);
    if (last) last.onended = close;
    return true;
  } catch {
    return false;
  }
}
