/**
 * The caret a pane hands to its composer as it becomes the focused one, and
 * whether it is still on its way.
 *
 * On its way is a fact of the first render, the focus itself comes 50 ms later.
 * In a window under 768 px the caret decides the card's shape (CHAT-FIELD-03),
 * so waiting for the focus drew one row and then two at every reload. The card
 * reads `caretDue` instead and is born on the rows it will keep. Whatever ends
 * the hand-over (landed, or refused because someone else holds the focus) also
 * ends the promise: from there only the real caret counts.
 *
 * Not while something is pressed. A pane becomes active on the PRESS of what is
 * clicked in it, and a card growing right then moved that thing before its click:
 * the first click on the work row of a narrow window did nothing. The promise is
 * not made, and the caret comes after the release.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { afterPress, pressed } from '../../lib/pointerPress';
import { composerMayTakeFocus, phoneWaitsForTheFinger } from './composerFocus';

export function useCaretOnArrival({ isFocused, textareaRef, paneRootRef }: {
  isFocused: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  paneRootRef: RefObject<HTMLElement | null>;
}): { caretDue: boolean; arrivedFrom: RefObject<Element | null> } {
  const comes = () => isFocused && !phoneWaitsForTheFinger() && !pressed();
  const [caretDue, setCaretDue] = useState(comes);
  const [seenFocused, setSeenFocused] = useState(isFocused);
  // What held the focus as the pane became the focused one: a later hand-over (`useComposerDock`) may take it from there.
  const arrivedFrom = useRef<Element | null>(null);
  // In the render itself: an effect would be the second pass this file removes.
  if (seenFocused !== isFocused) {
    setSeenFocused(isFocused);
    setCaretDue(comes());
  }

  // `preventScroll`: the composer is in view already, and working that out made
  // the browser lay out every scrollable ancestor, the message list included.
  //
  // The focus is given only if NOBODY took it meanwhile: this timer used to pull
  // it away from whatever the person had just opened (the model picker's search
  // got it at 25 ms and lost it at 29, so its arrows ended in the textarea). Who
  // holds the focus is noted as the pane becomes active, and it must not have
  // changed when the timer ends.
  useEffect(() => {
    if (!isFocused || phoneWaitsForTheFinger()) return;
    const at = document.activeElement;
    arrivedFrom.current = at;
    // A control of this pane that already holds the focus (a fold header
    // toggled from the keyboard, whose click activated the pane) keeps it.
    // Asked again when the timer ends: a menu can open and leave the focus where it was.
    const free = () => composerMayTakeFocus(at, paneRootRef.current);
    // Called off with the pane: tabs changed quickly must not leave a focus() in flight for one behind.
    return afterPress(() => {
      if (document.activeElement === at && free()) textareaRef.current?.focus({ preventScroll: true });
      setCaretDue(false);
    }, free() ? 50 : 0);
  }, [isFocused, textareaRef, paneRootRef]);

  return { caretDue, arrivedFrom };
}
