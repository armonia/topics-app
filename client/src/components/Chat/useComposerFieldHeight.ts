/**
 * HOW TALL THE COMPOSER'S TEXT FIELD IS: as tall as its text, up to a share of
 * the pane, then it scrolls.
 *
 * The one place that number lives. The cap follows the PANE and not the
 * window: a split cell and a phone with the keyboard up are both short panes,
 * and the pane's height already leaves the keyboard out. What shares the block
 * with the field (strips, attachments, the controls row) is subtracted, so a
 * full field still leaves the conversation its half.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { onScreenKeyboardUp } from '../../lib/onScreenKeyboard';
import { GREETING_TOP_GAP } from './useComposerDock';

/** The cap never goes below this, however short the pane: about seven lines. */
export const MIN_FIELD_CAP = 140;
/** One row, as tall as a finger. */
const ONE_ROW = 44;
const PANE_SHARE = 0.5;
const PANE_SHARE_EXPANDED = 0.8;

export interface FieldRoom {
  paneHeight: number;
  /** The rest of the composer block, greeting left out. */
  chrome: number;
  /** The greeting of an empty chat, which stays whole above the bar. */
  greeting: number;
}

/** The tallest the field may be, in pixels. */
export function fieldCap({ paneHeight, chrome, greeting }: FieldRoom, expanded: boolean, keyboardUp = false): number {
  const share = paneHeight * (expanded ? PANE_SHARE_EXPANDED : PANE_SHARE) - chrome;
  const underGreeting = greeting > 0 ? paneHeight - chrome - greeting - GREETING_TOP_GAP : Infinity;
  const cap = Math.max(MIN_FIELD_CAP, Math.round(Math.min(share, underGreeting)));
  // Over the keyboard of a phone on its side even the floor is taller than the
  // pane, and the field went over the header: there it takes what is left.
  return keyboardUp && paneHeight > 0 ? Math.max(ONE_ROW, Math.min(cap, Math.floor(paneHeight - chrome))) : cap;
}

export interface ComposerFieldHeight {
  /** The text does not fit in the normal cap: the enlarge button is offered. */
  overflows: boolean;
  expanded: boolean;
  toggle: () => void;
}

interface Args {
  message: string;
  paneHeight: number;
  inputAreaHeight: number;
  greetingHeight: number;
  inputAreaRef: RefObject<HTMLDivElement | null>;
  greetingRef: RefObject<HTMLDivElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}

export function useComposerFieldHeight({ message, paneHeight, inputAreaHeight, greetingHeight, inputAreaRef, greetingRef, textareaRef }: Args): ComposerFieldHeight {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  const fit = useCallback(() => {
    const ta = textareaRef.current;
    const block = inputAreaRef.current;
    if (!ta || !block) return;
    const blockHeight = block.getBoundingClientRect().height;
    // Hidden behind another tab: no box, so nothing to measure against.
    if (blockHeight === 0) return;
    // Read from the DOM, not from the props: they lag a frame behind the field.
    const greeting = greetingRef.current?.getBoundingClientRect().height ?? 0;
    const room = { paneHeight, chrome: blockHeight - greeting - ta.offsetHeight, greeting };
    const scrolled = ta.scrollTop;
    ta.style.height = 'auto';
    const text = ta.scrollHeight;
    const keyboardUp = onScreenKeyboardUp();
    ta.style.height = `${Math.min(text, fieldCap(room, expanded, keyboardUp))}px`;
    // Measuring collapsed the field, which scrolled it to its top.
    if (scrolled > 0) ta.scrollTop = scrolled;
    const tooLong = text > fieldCap(room, false, keyboardUp);
    setOverflows(tooLong);
    // A sent or shortened message gives the size back.
    if (!tooLong) setExpanded(false);
  }, [paneHeight, expanded, inputAreaRef, greetingRef, textareaRef]);

  // Before the paint, or the old height flashes. The two heights are here
  // because the room changes with them: a strip, an attachment, the greeting.
  useLayoutEffect(() => { fit(); }, [fit, message, inputAreaHeight, greetingHeight]);

  // The same text takes other rows at another WIDTH (a divider dragged, the
  // window resized). Only the width: the height is written here, and following
  // it would chase itself.
  const fitRef = useRef(fit);
  useLayoutEffect(() => { fitRef.current = fit; }, [fit]);
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    let lastWidth = ta.clientWidth;
    const ro = new ResizeObserver(() => {
      const w = ta.clientWidth;
      if (w === lastWidth) return;
      lastWidth = w;
      fitRef.current();
    });
    ro.observe(ta);
    return () => ro.disconnect();
  }, [textareaRef]);

  const toggle = useCallback(() => setExpanded((v) => !v), []);
  return { overflows, expanded, toggle };
}
