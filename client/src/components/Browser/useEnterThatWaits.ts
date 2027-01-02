import { useEffect, useRef, useState } from 'react';
import { useRefMirror } from '../../hooks/useRefMirror';

/** How long an Enter waits for the closed chats: they take a third of a second. */
const ENTER_WAITS_MS = 1500;

/**
 * An Enter pressed while the closed chats are on their way, with nothing chosen: the
 * one called like the text would be the first row. It is done when they are in, or
 * without them after a while; writing on takes it back.
 */
export function useEnterThatWaits(pending: boolean, submit: () => void): { hold: () => void; takeBack: () => void } {
  // Each held Enter has its number, 0 is none: one that was done, or timed out, says nothing of the next.
  const [held, setHeld] = useState(0);
  const [enoughOf, setEnoughOf] = useState(0);
  const countRef = useRef(0);
  const doneRef = useRef(0);
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => setEnoughOf(held), ENTER_WAITS_MS);
    return () => clearTimeout(timer);
  }, [held]);
  const due = held > 0 && (!pending || enoughOf === held);
  const submitRef = useRefMirror(submit);
  useEffect(() => {
    if (!due || doneRef.current === held) return;
    doneRef.current = held;
    submitRef.current();
  }, [due, held, submitRef]);
  return { hold: () => setHeld(++countRef.current), takeBack: () => setHeld(0) };
}
