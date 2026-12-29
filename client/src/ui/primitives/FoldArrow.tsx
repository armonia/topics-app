import { useRef, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useFoldAlong } from '../../lib/foldMotion';
import { ROW_CHEVRON } from '../../lib/selectionStyles';

const turned = (share: number): Keyframe => ({ rotate: `${share * 90}deg` });
const turnedUp = (share: number): Keyframe => ({ rotate: `${share * -90}deg` });

/**
 * THE ARROW OF WHAT OPENS UNDER ITS OWN ROW, the only one in the app: right when
 * folded, down when open, one size, and always FIRST on the row, before the
 * icon and the name. A `ChevronDown` at the end of a control means something
 * else: a menu opens over the page (`Select`, `Menu`).
 *
 * It turns on the fold's own clock. Without `open` it follows the `<details>`
 * whose `<summary>` it stands in (index.css), and no other one around it. `up` is for a strip docked over the composer,
 * whose panel unrolls above its row: the arrow points where the content goes.
 */
export function FoldArrow({ open, up = false, className = '', testId }: { open?: boolean; up?: boolean; className?: string; testId?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useFoldAlong(ref, !!open, up ? turnedUp : turned);
  return (
    <span
      ref={ref} aria-hidden="true" data-testid={testId} data-fold-arrow={open === undefined ? 'details' : ''}
      className={`flex flex-none ${className}`}
      style={{ rotate: open ? (up ? '-90deg' : '90deg') : undefined }}
    >
      <ChevronRight size={ROW_CHEVRON} />
    </span>
  );
}

/**
 * The icon of a dense row that opens (the tool rows of a chat), which turns into
 * the arrow under the pointer: the arrow keeps its place on the left and takes
 * no column of its own. With a finger, which rests on nothing, the two stand
 * side by side. The row carries `group/fold`.
 */
export function FoldIcon({ open, children, testId }: { open: boolean; children: ReactNode; testId?: string }) {
  return (
    <span className="relative inline-flex flex-none items-center gap-1.5 coarse:flex-row-reverse" data-testid={testId} data-open={open ? 'true' : 'false'}>
      <span className="inline-flex pointer-fine:transition-opacity pointer-fine:group-hover/fold:opacity-0 pointer-fine:group-focus-within/fold:opacity-0">{children}</span>
      <FoldArrow open={open} className="text-app-text-muted pointer-fine:absolute pointer-fine:inset-0 pointer-fine:items-center pointer-fine:justify-center pointer-fine:opacity-0 pointer-fine:transition-opacity pointer-fine:group-hover/fold:opacity-100 pointer-fine:group-focus-within/fold:opacity-100" />
    </span>
  );
}
