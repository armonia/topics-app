/**
 * HOLD TO TALK OR TAP, on the composer's microphone (CHAT-VOICE-HOLD-01).
 *
 * Pure on purpose: every way out of a press has to close the microphone, and
 * the only way to know it does is to drive each transition on its own.
 */

/** A release after this long is a hold: the note goes out. Sooner is a tap: hands free. */
export const HOLD_MS = 350;
/** Sliding the finger further than this from where it pressed throws the note away. */
export const CANCEL_DISTANCE = 80;
/** A held note with less sound than this is not a sentence. */
export const MIN_SPOKEN_MS = 600;

export type VoiceGesture =
  | { phase: 'idle' }
  /** The finger is down: nobody knows yet whether it is a tap or a hold. */
  | { phase: 'pressed'; pointerId: number; x: number; y: number; dx: number; dy: number; downAt: number; readyAt: number | null }
  /** Hands free. `stopArmed`: a press began on Stop itself, so its click counts. */
  | { phase: 'latched'; ready: boolean; stopArmed: boolean };

export type VoiceGestureEvent =
  | { type: 'down'; pointerId: number; x: number; y: number; at: number }
  | { type: 'move'; pointerId: number; x: number; y: number }
  | { type: 'up'; pointerId: number; at: number }
  /** The microphone is open and recording. */
  | { type: 'ready'; at: number }
  /** `keyboard`: Enter, Space or an assistive tool, with no press behind it. */
  | { type: 'click'; keyboard: boolean }
  /** The system took the gesture: `pointercancel`, the app left the screen. */
  | { type: 'abort'; pointerId?: number }
  /** The Cancel button. */
  | { type: 'cancel' }
  /** The recording ended elsewhere, or never opened. */
  | { type: 'ended' };

/**
 * What the caller does with the microphone. `discard`, `tooShort`, `notReady`
 * and `interrupted` all close it without sending; the last three say why.
 */
export type VoiceGestureEffect = 'start' | 'send' | 'discard' | 'tooShort' | 'notReady' | 'interrupted' | null;

export const IDLE_GESTURE: VoiceGesture = { phase: 'idle' };

export function slidAway(gesture: VoiceGesture): boolean {
  return gesture.phase === 'pressed' && Math.hypot(gesture.dx, gesture.dy) > CANCEL_DISTANCE;
}

export function voiceGestureReducer(
  gesture: VoiceGesture,
  event: VoiceGestureEvent,
): { gesture: VoiceGesture; effect: VoiceGestureEffect } {
  const stay = { gesture, effect: null };
  const end = (effect: VoiceGestureEffect) => ({ gesture: IDLE_GESTURE, effect });
  if (event.type === 'ended') return end(null);
  if (event.type === 'cancel') return end(gesture.phase === 'idle' ? null : 'discard');

  switch (gesture.phase) {
    case 'idle':
      if (event.type === 'down') {
        const { pointerId, x, y, at } = event;
        return { gesture: { phase: 'pressed', pointerId, x, y, dx: 0, dy: 0, downAt: at, readyAt: null }, effect: 'start' };
      }
      // A pointer's own click arrives after its press: only a bare one starts.
      if (event.type === 'click' && event.keyboard) {
        return { gesture: { phase: 'latched', ready: false, stopArmed: false }, effect: 'start' };
      }
      return stay;

    case 'pressed':
      if (event.type === 'ready') return { gesture: { ...gesture, readyAt: event.at }, effect: null };
      if (event.type === 'move' && event.pointerId === gesture.pointerId) {
        return { gesture: { ...gesture, dx: event.x - gesture.x, dy: event.y - gesture.y }, effect: null };
      }
      if (event.type === 'up' && event.pointerId === gesture.pointerId) {
        if (slidAway(gesture)) return end('discard');
        if (event.at - gesture.downAt < HOLD_MS) {
          return { gesture: { phase: 'latched', ready: gesture.readyAt !== null, stopArmed: false }, effect: null };
        }
        // The finger is already up and nobody would stop it: never record alone.
        if (gesture.readyAt === null) return end('notReady');
        return end(event.at - gesture.readyAt < MIN_SPOKEN_MS ? 'tooShort' : 'send');
      }
      if (event.type === 'abort' && (event.pointerId === undefined || event.pointerId === gesture.pointerId)) {
        return end(gesture.readyAt === null ? 'notReady' : 'interrupted');
      }
      return stay;

    case 'latched':
      if (event.type === 'ready') return { gesture: { ...gesture, ready: true }, effect: null };
      if (event.type === 'down') return { gesture: { ...gesture, stopArmed: true }, effect: null };
      if (event.type === 'click' && (event.keyboard || gesture.stopArmed)) return end(gesture.ready ? 'send' : 'discard');
      // A `pointercancel` over Stop stops nothing: only leaving the screen does.
      if (event.type === 'abort' && event.pointerId === undefined) return end('interrupted');
      return stay;
  }
}
