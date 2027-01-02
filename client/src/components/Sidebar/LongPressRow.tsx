import type { HTMLAttributes } from 'react';
import { useLongPress, openContextMenuAt } from '@/hooks/useLongPress';

/**
 * A row that, HELD DOWN, opens the same menu as the right click.
 *
 * A component and not the hook alone: `pressed` belongs to one row, and some rows
 * are drawn in a loop, where a hook cannot go. The echo click is eaten in CAPTURE
 * on the box, which covers every button inside without asking each to do it.
 */
export function LongPressRow({
  isTouch,
  children,
  onClickCapture,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { isTouch: boolean }) {
  const lp = useLongPress(openContextMenuAt, { enabled: isTouch });
  return (
    <div
      {...rest}
      {...lp.handlers}
      data-pressing={lp.pressed || undefined}
      onClickCapture={(e) => {
        if (lp.consumeClick()) { e.stopPropagation(); e.preventDefault(); return; }
        onClickCapture?.(e);
      }}
    >
      {children}
    </div>
  );
}
