import { ChevronRight, KanbanSquare } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '@/lib/board';
import { openTaskInApp } from '@/lib/openTaskLink';
import { PHASE_GLYPH, taskCardPhase } from '@/lib/taskCardState';
import { STATUS_DOT, STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import { COLUMN_GAP, ROW_CHEVRON, ROW_INSET, SIDEBAR_INDENT_STEP } from '@/lib/selectionStyles';
import { cn } from '@/lib/utils';
import { TaskActionLoader } from '@/components/Layout/StreamingIndicator';
import { StatusIcon } from '@/components/Board/atoms';
import { cardsNestSignal } from './topicCards';

// Dense like the sub-agent rows; under a finger every target is 44 high.
const NEST_LINE = 'flex items-center h-6 pointer-coarse:h-11 text-mini text-app-text-secondary hover:text-app-text transition-colors';

/**
 * The accordion of the open cards a chat opened, under that chat's row: a
 * header with the count and one signal (a dot while one is worked, the wait
 * glyph while one waits for review or in the queue), the rows once opened.
 * Each row opens its card on the board.
 */
export function TopicCardsNest({ cards, depth, open, onToggle }: {
  cards: readonly BoardTask[];
  depth: number;
  open: boolean;
  onToggle: () => void;
}) {
  const tr = useT();
  const signal = cardsNestSignal(cards);
  const label = cards.length === 1 ? tr('sidebar.cards.one') : tr('sidebar.cards.many', { n: cards.length });
  return (
    <div data-testid="topic-cards-nest" className="flex flex-col">
      <button
        type="button"
        data-testid="topic-cards-toggle"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(NEST_LINE, 'self-start')}
        style={{ marginLeft: ROW_INSET + depth * SIDEBAR_INDENT_STEP, gap: COLUMN_GAP }}
      >
        <ChevronRight size={ROW_CHEVRON} aria-hidden className={cn('transition-transform duration-fast', open && 'rotate-90')} />
        <KanbanSquare size={ROW_CHEVRON} aria-hidden />
        <span>{label}</span>
        {signal === 'working'
          ? <span role="img" className={cn('h-1.5 w-1.5 rounded-full', STATUS_DOT.working)} aria-label={tr('sidebar.cards.working')} />
          : signal && (
            <span role="img" aria-label={tr(signal === 'review' ? 'sidebar.cards.review' : 'sidebar.cards.waiting')} className="inline-flex">
              <STATUS_ICON.wait size={11} aria-hidden className={STATUS_INK.wait} />
            </span>
          )}
      </button>
      {open && cards.map((c) => {
        const phase = taskCardPhase(c);
        return (
          <button
            key={c.id}
            type="button"
            data-testid="topic-card-row"
            data-phase={phase}
            onClick={() => openTaskInApp({ taskId: c.id })}
            title={c.text}
            // The row inset on both sides, like every child row: inside a
            // project's card nothing reaches its edges.
            className={cn(NEST_LINE, 'min-w-0 text-left')}
            style={{ marginInline: ROW_INSET, paddingLeft: (depth + 1) * SIDEBAR_INDENT_STEP, gap: COLUMN_GAP }}
          >
            {phase === 'working'
              ? <TaskActionLoader taskId={c.id} size={12} className="flex-shrink-0" />
              : <span className="flex-shrink-0 inline-flex"><StatusIcon status={PHASE_GLYPH[phase]} className="h-3 w-3" /></span>}
            <span className="truncate">{c.text}</span>
          </button>
        );
      })}
    </div>
  );
}
