/**
 * The DOM side of `voiceGesture.ts`: which events feed the machine, and what
 * each of its effects does to the recorder.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { IDLE_GESTURE, slidAway, voiceGestureReducer, type VoiceGesture, type VoiceGestureEvent } from './voiceGesture';

/** How far the button follows the finger: short of the hint beside the clock. */
const FOLLOW_LIMIT = 56;
const follow = (d: number) => Math.max(-FOLLOW_LIMIT, Math.min(FOLLOW_LIMIT, d));

export type VoiceNotice = 'chat.recording.holdWhileSpeaking' | 'chat.recording.notReady' | 'chat.recording.interrupted';

export function useVoiceGesture({ isRecording, start, send, cancel, notify }: {
  isRecording: boolean;
  /** Resolves false when the microphone did not open, or was cancelled while opening. */
  start: () => Promise<boolean>;
  send: () => void;
  cancel: () => void;
  notify: (key: VoiceNotice) => void;
}) {
  const [gesture, setGesture] = useState<VoiceGesture>(IDLE_GESTURE);
  const gestureRef = useRef(gesture);
  // The callbacks change on every render of the composer, the window listeners
  // of a press must not.
  const live = useRef({ isRecording, start, send, cancel, notify });
  live.current = { isRecording, start, send, cancel, notify };
  // An opening that resolves late must not speak for a newer press.
  const ticketRef = useRef(0);
  const stopListeningRef = useRef<(() => void) | null>(null);

  const dispatch = useCallback(function dispatch(event: VoiceGestureEvent) {
    let from = gestureRef.current;
    // Started by the keyboard shortcut: hands free like a tap.
    if (from.phase === 'idle' && live.current.isRecording) from = { phase: 'latched', ready: true, stopArmed: false };
    const { gesture: next, effect } = voiceGestureReducer(from, event);
    gestureRef.current = next;
    setGesture(next);
    if (next.phase !== 'pressed') { stopListeningRef.current?.(); stopListeningRef.current = null; }
    if (effect === 'start') {
      const ticket = ++ticketRef.current;
      void live.current.start().then((ok) => {
        if (ticket === ticketRef.current) dispatch(ok ? { type: 'ready', at: Date.now() } : { type: 'ended' });
      });
    } else if (effect === 'send') {
      ticketRef.current++;
      live.current.send();
    } else if (effect) {
      ticketRef.current++;
      live.current.cancel();
      if (effect === 'tooShort') live.current.notify('chat.recording.holdWhileSpeaking');
      else if (effect === 'notReady') live.current.notify('chat.recording.notReady');
      else if (effect === 'interrupted') live.current.notify('chat.recording.interrupted');
    }
  }, []);

  // Stopped from outside this button (the shortcut, an interrupted track).
  const wasRecordingRef = useRef(isRecording);
  useEffect(() => {
    if (wasRecordingRef.current && !isRecording && gestureRef.current.phase === 'latched') dispatch({ type: 'ended' });
    wasRecordingRef.current = isRecording;
  }, [isRecording, dispatch]);

  // Off the screen: a held note always stops; hands free only under a finger,
  // where leaving the app is leaving the recording. A desktop keeps talking
  // while another window is in front.
  const active = gesture.phase !== 'idle' || isRecording;
  useEffect(() => {
    if (!active) return;
    const leave = () => {
      if (document.visibilityState !== 'hidden') return;
      if (gestureRef.current.phase !== 'pressed' && !window.matchMedia('(pointer: coarse)').matches) return;
      dispatch({ type: 'abort' });
    };
    document.addEventListener('visibilitychange', leave);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', leave);
      window.removeEventListener('pagehide', leave);
    };
  }, [active, dispatch]);

  useEffect(() => () => { stopListeningRef.current?.(); }, []);

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    // The caret stays in the field, and no selection or loupe starts. Not on
    // Stop: WebKit drops the click of a prevented touch, and Stop acts on it.
    if (gestureRef.current.phase !== 'latched' && !live.current.isRecording) e.preventDefault();
    dispatch({ type: 'down', pointerId: e.pointerId, x: e.clientX, y: e.clientY, at: Date.now() });
    if (gestureRef.current.phase !== 'pressed') return;
    // Listened on the window, and added here and not in an effect: a release
    // can arrive before React has run one.
    const move = (ev: PointerEvent) => dispatch({ type: 'move', pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY });
    const up = (ev: PointerEvent) => dispatch({ type: 'up', pointerId: ev.pointerId, at: Date.now() });
    const lost = (ev: PointerEvent) => dispatch({ type: 'abort', pointerId: ev.pointerId });
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', lost);
    stopListeningRef.current = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', lost);
    };
  }, [dispatch]);

  const onClick = useCallback((e: React.MouseEvent) => dispatch({ type: 'click', keyboard: e.detail === 0 }), [dispatch]);
  // iOS answers a long press with its own menu, over the button.
  const onContextMenu = useCallback((e: React.MouseEvent) => e.preventDefault(), []);
  const cancelNow = useCallback(() => dispatch({ type: 'cancel' }), [dispatch]);

  const holding = gesture.phase === 'pressed';
  return {
    /** `latched` also for a recording started by the shortcut. */
    mode: holding ? 'holding' as const : gesture.phase === 'latched' || isRecording ? 'latched' as const : 'idle' as const,
    slidAway: slidAway(gesture),
    offset: gesture.phase === 'pressed' ? { x: follow(gesture.dx), y: follow(gesture.dy) } : null,
    cancel: cancelNow,
    handlers: { onPointerDown, onClick, onContextMenu },
  };
}
