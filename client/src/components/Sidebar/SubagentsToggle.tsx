import { Bot, ChevronRight, MessageSquare } from 'lucide-react';
import type { AttentionTier } from '@/state/attention';
import { cn } from '@/lib/utils';
import { ON_FILL_TEXT, ROW_CHEVRON, ROW_CHEVRON_SLOT } from '@/lib/selectionStyles';
import { STATUS_INK } from '../../lib/statusVisual';
import { RowCountChip } from './RowCountChip';

/** What the chevron of a row that launched sub-agents says and does. */
export interface SubagentsToggleState {
  open: boolean;
  /** The count and how many work: the words the header row used to show. */
  label: string;
  /** Sub-agents under the row, nested ones included: the number of its chip.
   *  0 on a chat whose only children are cards (the chevron still opens them). */
  count: number;
  /** Every child under the row is a sub-topic: the chip is not about agents. */
  topicsOnly?: boolean;
  /** Folded away: the most urgent lit tier under the row, and a chat at work
   *  there. The row wears them as its own. */
  hidden?: { tier: AttentionTier | null; workingId: string | null };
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
 * more. It takes the working ink while one of them works, as the header's dot
 * did. Chat and terminal rows draw the same one.
 */
export function SubagentsToggle({ state, onFill = false }: { state: SubagentsToggleState; onFill?: boolean }) {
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
        // Under a finger the hit box is 44 wide while the flow keeps the 8px
        // the slot takes (-16 left into the indent, -20 right): the column
        // does not move, and z-10 keeps the arrow above the name it overlaps.
        'pointer-coarse:w-11 pointer-coarse:-ml-4 pointer-coarse:-mr-5 relative z-10',
        'tap-expand-y h-full transition-colors',
        // On a row filled with the wait tint the status ink is the tint itself: the row's own ink reads.
        onFill ? ON_FILL_TEXT : state.needsYou ? STATUS_INK.wait : state.agents > 0 && STATUS_INK.working)}
    >
      <ChevronRight size={ROW_CHEVRON} className={cn('transition-transform duration-fast', state.open && 'rotate-90')} />
    </button>
  );
}

/**
 * The count of a row's sub-agents, as a chip beside its name (17/12): closed,
 * the row keeps only this of its children, and the chip opens and closes them
 * like the chevron. The same chip that counts the chat's cards
 * (`TopicCardsChip`), with the chevron's inks: wait over working.
 */
export function SubagentsChip({ state, onFill }: { state: SubagentsToggleState; onFill: boolean }) {
  return (
    <RowCountChip
      icon={state.topicsOnly ? MessageSquare : Bot}
      count={state.count}
      label={state.label}
      ink={state.needsYou ? STATUS_INK.wait : state.agents > 0 ? STATUS_INK.working : undefined}
      signal={state.needsYou ? 'needs-you' : state.agents > 0 ? 'working' : undefined}
      open={state.open}
      onToggle={state.onToggle}
      onFill={onFill}
      testId="subagents-chip"
    />
  );
}
