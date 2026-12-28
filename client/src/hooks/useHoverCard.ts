/**
 * When a hover card of the chat is open (CHAT-USAB-02, -03, -19): after a short
 * wait under the pointer, so crossing a line of paths does not flash cards; at
 * once with the keyboard focus or a tap; and on a held finger. Escape, leaving,
 * moving the focus away or touching elsewhere closes it.
 */
import { useCallback, useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type RefObject, type TouchEvent } from 'react';
import { useDismissable } from './useDismissable';
import { useLongPress } from './useLongPress';

export const HOVER_OPEN_MS = 350;

export function useHoverCard(anchor: RefObject<HTMLElement | null>, card: RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(false);
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Giving the focus back to the anchor after Escape must not reopen the card.
  const returning = useRef(false);
  const close = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(false);
    setHeld(false);
  }, []);
  const show = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(true);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  const longPress = useLongPress(() => { setHeld(true); show(); });
  // A held finger has no «leave»: the card goes with the next touch outside.
  useDismissable({ open: open && held, onClose: close, refs: [anchor, card], restoreFocus: false });

  const inside = (node: EventTarget | null) => node instanceof Node && !!(anchor.current?.contains(node) || card.current?.contains(node));

  const handlers = {
    onMouseEnter: () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(show, HOVER_OPEN_MS);
    },
    onMouseLeave: close,
    onFocus: () => {
      if (returning.current) returning.current = false;
      else if (anchor.current?.matches(':focus-visible')) show();
    },
    onBlur: (e: FocusEvent) => { if (!inside(e.relatedTarget)) close(); },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open) {
        e.stopPropagation();
        close();
        if (e.target !== anchor.current) {
          returning.current = true;
          anchor.current?.focus();
        }
      } else if ((e.key === 'Enter' || e.key === 'ArrowDown') && e.target === anchor.current) {
        // The card is drawn outside the message: Tab would not reach its buttons.
        e.preventDefault();
        show();
        requestAnimationFrame(() => card.current?.querySelector('button')?.focus());
      }
    },
    onClick: (e: MouseEvent) => {
      // The click that ends a held finger belongs to the gesture, not to the row under it.
      if (longPress.consumeClick()) { e.stopPropagation(); e.preventDefault(); return; }
      show();
    },
    onContextMenu: (e: MouseEvent) => { if (longPress.pressed || held) e.preventDefault(); },
    onTouchStart: (e: TouchEvent) => {
      // The message around the path has a held-finger gesture of its own.
      if (anchor.current?.contains(e.target as Node)) e.stopPropagation();
      longPress.handlers.onTouchStart(e);
    },
    onTouchMove: longPress.handlers.onTouchMove,
    onTouchEnd: longPress.handlers.onTouchEnd,
    onTouchCancel: longPress.handlers.onTouchCancel,
  };
  return { open, close, show, handlers };
}
