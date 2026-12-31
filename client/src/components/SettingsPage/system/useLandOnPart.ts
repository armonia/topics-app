/**
 * The entries of this page are tall blocks, and what stands above them grows as
 * its reads answer. While an address is lit, keep the TOP of its block in view:
 * centring it would hide its title, and a late answer would push it away. A
 * wheel or a finger ends it at once.
 */
import { useEffect } from 'react';
import { usePageRows } from '../../Shared/rowLook';
import { jumpToPart, partId } from './jumpToPart';

export function useLandOnPart(ids: readonly string[]): void {
  const lit = usePageRows()?.lit ?? null;
  const mine = lit && ids.includes(lit) ? lit : null;
  useEffect(() => {
    if (!mine) return;
    const part = document.getElementById(partId(mine));
    const column = part?.parentElement;
    if (!part || !column) return;
    const watch = new ResizeObserver(() => { part.scrollIntoView({ block: 'start' }); });
    const stop = () => watch.disconnect();
    window.addEventListener('wheel', stop, { once: true, passive: true });
    window.addEventListener('touchstart', stop, { once: true, passive: true });
    jumpToPart(mine);
    watch.observe(column);
    return () => {
      stop();
      window.removeEventListener('wheel', stop);
      window.removeEventListener('touchstart', stop);
    };
  }, [mine]);
}
