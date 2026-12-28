import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ON_FILL_CHIP } from '@/lib/selectionStyles';
import { Button } from '@/ui/primitives/Button';

/*
 * The chip's own box over the `Button` primitive's `sm` box: the 18px chip the
 * row's other chip (`WorktreeChip`) draws, not the 24px command. Important,
 * because the primitive's size classes are in the same list and the order of
 * the CSS, not of the list, would pick the winner.
 */
const CHIP_BOX = '!h-4.5 !gap-1 !rounded-md !font-normal leading-none tabular-nums tap-expand-y';
/* Off a fill: the quiet tint of the worktree chip, held under the pointer. */
const CHIP_QUIET = 'bg-app-hover hover:!bg-app-hover';
/* On an attention fill: `ON_FILL_CHIP`, held against the button's own ink and hover. */
const CHIP_ON_FILL = `${ON_FILL_CHIP} !text-inherit hover:!text-inherit hover:!bg-[var(--fill-plate)]`;

/**
 * A SMALL BUTTON INSIDE A SIDEBAR ROW, beside the row's name: the shape every
 * chip of a row shares, whatever it opens (a chat's children, a project's
 * board). `label` is its name and its tooltip: the figures inside are drawn
 * for the eye and hidden from a screen reader.
 */
export function RowChip({ label, tip = label, onPress, expanded, onFill, testId, className, tight = false, children }: {
  label: string;
  /** The tooltip, when it is not the whole label; empty = none. */
  tip?: string;
  /** Absent = a sign and not a command: the row around it already does what a press would. */
  onPress?: () => void;
  /** Only for a chip that opens something under its row. */
  expanded?: boolean;
  onFill: boolean;
  testId: string;
  className?: string;
  /** 4px at the sides instead of 6: beside a name that needs the room. */
  tight?: boolean;
  children: ReactNode;
}) {
  const box = cn(CHIP_BOX, tight ? '!px-1' : '!px-1.5');
  const content = <>{children}<span className="sr-only">{label}</span></>;
  if (!onPress) {
    return (
      <span data-testid={testId} data-tip={tip || undefined} className={cn('inline-flex shrink-0 items-center justify-center whitespace-nowrap text-mini text-app-text-secondary', box, onFill ? CHIP_ON_FILL : CHIP_QUIET, className)}>
        {content}
      </span>
    );
  }
  return (
    // The span keeps the press on the chip: the row around it selects the tab
    // on a click and renames it on a double click.
    <span className="contents" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <Button
        variant="ghost"
        size="sm"
        onClick={onPress}
        expanded={expanded}
        title={tip || undefined}
        testId={testId}
        className={cn(box, onFill ? CHIP_ON_FILL : CHIP_QUIET, className)}
      >
        {content}
      </Button>
    </span>
  );
}

/**
 * THE COUNT OF A ROW'S CHILDREN, as a chip beside the row's name: a glyph that
 * says what they are, the number, and the glyph in the ink of their one signal.
 * A chat row draws one per kind of child (sub-agents, cards: 17/12, "as if it
 * were a sub-agent"), so the two counts read as the same thing. Closed,
 * the chip is all that is left of the children on the row; pressed, it opens
 * and closes them like the row's chevron. Drawn in the shape of the row's
 * other chip (`WorktreeChip`), on the design system's `Button`.
 */
export function RowCountChip({ icon: Icon, count, label, tip, ink, open, onToggle, onFill, testId, signal }: {
  icon: LucideIcon;
  count: number;
  /** The words for the count and its signal: the chip's name and tooltip. */
  label: string;
  tip?: string;
  /** The glyph's ink off a fill (working, waiting); absent = the chip's own. */
  ink?: string;
  /** Only for a chip that opens something under its row. */
  open?: boolean;
  onToggle?: () => void;
  onFill: boolean;
  testId: string;
  signal?: string;
}) {
  return (
    <RowChip label={label} tip={tip} onPress={onToggle} expanded={open} onFill={onFill} testId={testId}>
      <Icon size={11} aria-hidden="true" className={cn('flex-shrink-0', !onFill && ink)} />
      <span aria-hidden="true" data-count={count} data-signal={signal}>{count > 99 ? '99+' : count}</span>
    </RowChip>
  );
}
