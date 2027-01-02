import { Bot, RotateCcw } from 'lucide-react';
import type { BoardTask } from '../../lib/board';
import { useT } from '../../hooks/useT';
import { useTaskContext } from '../../hooks/useTaskContext';
import { asksForAttention } from '../../lib/contextAttention';
import { cardIsMetered, cardWork } from '../../lib/meterReading';
import { useChildrenOf } from '../../state/childWork';
import { ContextShare } from './ContextShare';
import { WorkMeter } from './WorkMeter';
import '../../lib/i18n-card-words';

/**
 * Where a card's work stands: its time, and under it only what a glance can
 * act on. More than one attempt, a context close to its end, how many
 * sub-agents. What the session weighs (tokens, memory, processor) is in the
 * card's panel: on the face it was five lines nobody acted on.
 */
export function CardWork({ task }: { task: BoardTask }) {
  const tr = useT();
  const topicId = task.status === 'in_progress' ? task.assignedTopicId : null;
  const context = useTaskContext(topicId);
  const agents = useChildrenOf(topicId).length;
  const attempts = task.status === 'in_progress' ? task.dispatchAttempts ?? 0 : 0;
  return (
    <>
      {cardIsMetered(task) && <WorkMeter size="card" work={cardWork(task)} context={context} />}
      {(attempts > 1 || asksForAttention(context) || agents > 0) && (
        <div data-testid="card-work-row" className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1 overflow-hidden text-compact leading-4 md:text-mini tabular-nums text-app-text-secondary">
          {attempts > 1 && (
            <span data-testid="card-attempts" title={tr('board.card.attemptTitle')} className="inline-flex items-center gap-1 whitespace-nowrap">
              <RotateCcw size={11} aria-hidden="true" />{tr('board.card.attempt', { n: attempts })}
            </span>
          )}
          <ContextShare measure={context} />
          {agents > 0 && (
            <span data-testid="card-children" title={tr(agents === 1 ? 'board.card.childrenTitleOne' : 'board.card.childrenTitle', { n: agents })} className="inline-flex items-center gap-1 whitespace-nowrap">
              <Bot size={11} aria-hidden="true" />{agents}
            </span>
          )}
        </div>
      )}
    </>
  );
}
