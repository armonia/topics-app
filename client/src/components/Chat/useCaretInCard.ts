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
import { afterPress } from '../../lib/pointerPress';

export function useCaretInCard() {
  const [inside, setInside] = useState(false);
  const pendingRef = useRef<(() => void) | null>(null);
  useEffect(() => () => pendingRef.current?.(), []);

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
    pendingRef.current = afterPress(() => { if (!row.contains(document.activeElement)) setInside(false); });
  }, []);

  return { inside, onFocus, onBlur };
}
