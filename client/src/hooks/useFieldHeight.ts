import { useLayoutEffect, type RefObject } from 'react';

/** A long text has room: the field grows up to half of the pane, then scrolls. */
export function useFieldHeight(fieldRef: RefObject<HTMLTextAreaElement | null>, rootRef: RefObject<HTMLDivElement | null>, text: string): void {
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = Math.max(120, (rootRef.current?.clientHeight ?? 0) / 2);
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [fieldRef, rootRef, text]);
}
