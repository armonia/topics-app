import { useEffect } from 'react';
import { REVEAL_LINKED_EVENT } from '../lib/revealLinked';

/** A link opened something: on the phone the column steps aside, so what is seen is the thing and not the list. */
export function useRevealLinked(isMobile: boolean, setSidebarCollapsed: (collapsed: boolean) => void): void {
  useEffect(() => {
    if (!isMobile) return;
    const reveal = () => setSidebarCollapsed(true);
    window.addEventListener(REVEAL_LINKED_EVENT, reveal);
    return () => window.removeEventListener(REVEAL_LINKED_EVENT, reveal);
  }, [isMobile, setSidebarCollapsed]);
}
