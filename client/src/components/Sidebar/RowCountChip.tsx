import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ON_FILL_TEXT_SOFT } from '@/lib/selectionStyles';

/**
 * THE COUNT OF A ROW'S CHILDREN, as a chip beside the row's name: a glyph that
 * says what they are, the number, and the glyph in the ink of their one signal.
 * A chat row draws one per kind of child (sub-agents, cards: 17/12, «come se
 * fosse un sotto agente»), so the two counts read as the same thing. Closed,
 * the chip is all that is left of the children on the row; pressed, it opens
 * and closes them like the row's chevron. Drawn in the shape of the row's
 * other chip (`WorktreeChip`).
 */
export function RowCountChip({ icon: Icon, count, label, ink, open, onToggle, onFill, testId, signal }: {
  icon: LucideIcon;
  count: number;
  /** The words for the count and its signal: the chip's name and tooltip. */
  label: string;
  /** The glyph's ink off a fill (working, waiting); absent = the chip's own. */
  ink?: string;
  open: boolean;
  onToggle: () => void;
  onFill: boolean;
  testId: string;
  signal?: string;
}) {
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onToggle(); }}
      onDoubleClick={(e) => e.stopPropagation()}
      aria-expanded={open}
      aria-label={label}
      title={label}
      data-testid={testId}
      data-count={count}
      data-signal={signal}
      className={cn(
        'flex-shrink-0 flex items-center gap-1 h-4.5 px-1.5 rounded-md',
        'text-mini leading-none tabular-nums transition-colors tap-expand-y',
        onFill ? cn(ON_FILL_TEXT_SOFT, 'bg-white/15') : 'text-app-text-secondary bg-app-hover hover:text-app-text',
      )}
    >
      <Icon size={11} aria-hidden="true" className={cn('flex-shrink-0', !onFill && ink)} />
      <span>{count}</span>
    </button>
  );
}
