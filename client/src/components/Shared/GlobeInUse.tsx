/**
 * A PAGE AN AGENT DRIVES (LAYOUT-51): the globe turns. One element moves, by
 * `transform` alone, on the compositor: no clock of ours and nothing drawn again.
 * Out of sight it is held still; with reduced motion it is the globe filled in.
 */
import { cn } from '../../lib/utils';

let watcher: IntersectionObserver | null = null;
/** One observer for every globe. */
function heldOutOfSight(el: HTMLElement | null): (() => void) | undefined {
  if (!el || typeof IntersectionObserver === 'undefined') return undefined;
  watcher ??= new IntersectionObserver((seen) => { for (const e of seen) (e.target as HTMLElement).toggleAttribute('data-still', !e.isIntersecting); });
  watcher.observe(el);
  return () => watcher?.unobserve(el);
}

const LINES = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true } as const;

export function GlobeInUse({ size = 11, className }: { size?: number; className?: string }) {
  return (
    <span ref={heldOutOfSight} data-testid="globe-in-use" className={cn('globe-in-use', className)} style={{ width: size, height: size }}>
      <svg {...LINES}><circle cx="12" cy="12" r="10" /><path d="M2 12h20" /></svg>
      <svg {...LINES} className="globe-turn"><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /></svg>
    </span>
  );
}
