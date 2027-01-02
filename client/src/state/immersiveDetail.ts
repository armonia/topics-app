/**
 * A full-screen reading open on a phone (the Posta's delivery): the bottom row of buttons steps aside, as it does for a
 * chat. Said by whoever draws it, read by the shell.
 */
import { useEffect, useSyncExternalStore, type RefObject } from 'react';

let open = 0;
const listeners = new Set<() => void>();
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const change = (by: number) => { open += by; for (const l of listeners) l(); };

export const useImmersiveDetail = (): boolean => useSyncExternalStore(subscribe, () => open > 0, () => false);

/** While `active` and `ref` is on screen: a tab switched away keeps it mounted, and must give the buttons back. */
export function useClaimImmersive(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    let claimed = false;
    const claim = (want: boolean) => { if (want !== claimed) { claimed = want; change(want ? 1 : -1); } };
    if (typeof IntersectionObserver === 'undefined') { claim(true); return () => claim(false); }
    const io = new IntersectionObserver(([entry]) => claim(!!entry?.isIntersecting));
    io.observe(el);
    return () => { io.disconnect(); claim(false); };
  }, [ref, active]);
}
