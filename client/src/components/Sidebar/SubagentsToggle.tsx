import { cn } from '@/lib/utils';
import { ROW_CHEVRON_HIT, ROW_CHEVRON_SLOT } from '@/lib/selectionStyles';
import { FoldArrow } from '../../ui/primitives/FoldArrow';

/** What the chevron of a row that launched sub-agents says and does. */
export interface SubagentsToggleState {
  open: boolean;
  /** Shut over the row in front: the parent is lit in its place. */
  holdsFront: boolean;
  /** The count and how many work: the words the header row used to show. */
  label: string;
  /** Sub-agents under the row, nested ones included: the number of its chip.
   *  0 on a chat whose only children are cards (the chevron still opens them). */
  count: number;
  /** Agents at work at any depth under the row (SUBAGENT-30). */
  agents: number;
  /** A child waits on the person: the chevron takes the wait ink (over the
   *  working one, the same order as everywhere else). */
  needsYou: boolean;
  onToggle: () => void;
}

/**
 * The row that launched sub-agents IS their accordion (asked on 25/11: the tab
 * itself, not a row under it): its chevron opens and closes them, in the slot
 * where a project row keeps its own, and there is no header row under it any
 * more. Chat and terminal rows draw the same one.
 */
export function SubagentsToggle({ state }: { state: SubagentsToggleState }) {
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); state.onToggle(); }}
      aria-expanded={state.open}
      aria-label={state.label}
      title={state.label}
      data-testid="subagents-accordion"
      data-agents={state.agents || undefined}
      data-needs-you={state.needsYou || undefined}
      className={cn(
        ROW_CHEVRON_SLOT,
        ROW_CHEVRON_HIT,
        // No state in its ink: what the children do is said at the end of the row.
        'tap-expand-y h-full transition-colors text-app-text-secondary hover:text-app-text')}
    >
      <FoldArrow open={state.open} />
    </button>
  );
}
