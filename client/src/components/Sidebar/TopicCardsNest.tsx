import { KanbanSquare } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '@/lib/board';
import { openTaskInApp } from '@/lib/openTaskLink';
import { PHASE_GLYPH, taskCardPhase } from '@/lib/taskCardState';
import { STATUS_INK } from '../../lib/statusVisual';
import { COLUMN_GAP, ROW_INSET, SIDEBAR_INDENT_STEP } from '@/lib/selectionStyles';
import { cn } from '@/lib/utils';
import { Button } from '../../ui/primitives/Button';
import { TaskActionLoader } from '@/components/Layout/StreamingIndicator';
import { StatusIcon } from '@/components/Board/atoms';
import { cardsNestSignal } from './topicCards';
import { RowCountChip } from './RowCountChip';

/** What the chip of a chat that opened cards says and does. */
export interface TopicCardsChipState {
  cards: readonly BoardTask[];
  /** The chat is open: its children (sub-agents and cards) show under it. */
  open: boolean;
  /** Opens and closes the chat's children, like the row's chevron. */
  onToggle: () => void;
}

/**
 * The count of the open cards a chat opened, as a chip beside the chat's name
 * (asked on 17/12: «non sotto la tab ma direttamente dentro la tab come se
 * fosse un sotto agente»). The chat stays ONE row: the chip is the same one
 * that counts its sub-agents (`RowCountChip`), and like it opens the chat's
 * children under the row. Its glyph takes the ink of the one signal of the
 * cards: working while one is worked, the wait ink while one waits for review
 * or in the queue.
 */
export function TopicCardsChip({ state, onFill }: { state: TopicCardsChipState; onFill: boolean }) {
  const tr = useT();
  const { cards, open, onToggle } = state;
  const signal = cardsNestSignal(cards);
  const count = cards.length === 1 ? tr('sidebar.cards.one') : tr('sidebar.cards.many', { n: cards.length });
  const signalWords = signal === 'working' ? tr('sidebar.cards.working')
    : signal === 'review' ? tr('sidebar.cards.review')
      : signal === 'todo' ? tr('sidebar.cards.waiting') : '';
  return (
    <RowCountChip
      icon={KanbanSquare}
      count={cards.length}
      label={signalWords ? `${count} · ${signalWords}` : count}
      ink={signal === 'working' ? STATUS_INK.working : signal ? STATUS_INK.wait : undefined}
      signal={signal ?? undefined}
      open={open}
      onToggle={onToggle}
      onFill={onFill}
      testId="topic-cards-chip"
    />
  );
}

// The design system's small ghost button, kept dense: regular weight like the
// sub-agent rows, and 44 high under a finger.
const NEST_BUTTON = 'pointer-coarse:h-11 !font-normal !justify-start min-w-0';
// The ghost button's own side padding (`px-2` of size `sm`): taken off the indent
// so its content starts in the column a plain row would.
const BUTTON_PAD = 8;

/**
 * The open cards a chat opened, under that chat's row once the chat is opened
 * (its chevron or one of its chips), one level deeper like its sub-agents. Each row opens its card on the
 * board.
 */
export function TopicCardRows({ cards, depth }: { cards: readonly BoardTask[]; depth: number }) {
  return (
    <>
      {cards.map((c) => {
        const phase = taskCardPhase(c);
        return (
          // The row inset on both sides, like every child row: inside a
          // project's card nothing reaches its edges.
          <div
            key={c.id}
            data-testid="topic-card-row"
            data-phase={phase}
            title={c.text}
            className="flex min-w-0"
            style={{ marginInline: ROW_INSET, paddingLeft: depth * SIDEBAR_INDENT_STEP - BUTTON_PAD }}
          >
            <Button variant="ghost" size="sm" onClick={() => openTaskInApp({ taskId: c.id })} className={cn(NEST_BUTTON, 'flex-1 !shrink')}>
              <span className="flex min-w-0 items-center" style={{ gap: COLUMN_GAP }}>
                {phase === 'working'
                  ? <TaskActionLoader taskId={c.id} size={12} className="flex-shrink-0" />
                  : <span className="flex-shrink-0 inline-flex"><StatusIcon status={PHASE_GLYPH[phase]} className="h-3 w-3" /></span>}
                <span className="truncate">{c.text}</span>
              </span>
            </Button>
          </div>
        );
      })}
    </>
  );
}
