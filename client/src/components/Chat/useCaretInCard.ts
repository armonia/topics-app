/**
 * Whether the caret is in the composer's row: what puts the phone's words on a
 * row of their own (CHAT-FIELD-03).
 *
 * Not `:focus-within`. The focus leaves on the PRESS of whatever is tapped, and
 * a card folding right then moved that thing before its click: the tap on the
 * work row, or on a button in the transcript, did nothing. So the card folds
 * only once the press is over and its click has been given.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export function useCaretInCard() {
  const [inside, setInside] = useState(false);
  const pressedRef = useRef(false);
  const pendingRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const down = () => { pressedRef.current = true; };
    const up = () => { pressedRef.current = false; };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      pendingRef.current?.();
    };
  }, []);

  const onFocus = useCallback((e: React.FocusEvent<HTMLElement>) => {
    // A portalled menu bubbles here through React without being in the row.
    if (!e.currentTarget.contains(e.target)) return;
    pendingRef.current?.();
    setInside(true);
  }, []);

  const onBlur = useCallback((e: React.FocusEvent<HTMLElement>) => {
    const row = e.currentTarget;
    if (!row.contains(e.target) || row.contains(e.relatedTarget)) return;
    pendingRef.current?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A task later: after the click of the press that took the focus.
    const fold = () => { timer = setTimeout(() => { if (!row.contains(document.activeElement)) setInside(false); }, 0); };
    const released = () => { stop(); fold(); };
    const stop = () => {
      window.removeEventListener('pointerup', released);
      window.removeEventListener('pointercancel', released);
    };
    pendingRef.current = () => { stop(); clearTimeout(timer); };
    if (!pressedRef.current) { fold(); return; }
    window.addEventListener('pointerup', released);
    window.addEventListener('pointercancel', released);
  }, []);

  return { inside, onFocus, onBlur };
}
