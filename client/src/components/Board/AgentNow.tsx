import '../../lib/i18n-board-words';
import { isAgentWorking } from '../../../../shared/board-base';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';

type Asking = Pick<BoardTask, 'status' | 'dispatchState' | 'owedAnswers'>;

/** An answer given on the card that its agent has not read yet: said until it has, or the person cannot tell it from a lost one. */
export function OwedAnswers({ task, className = '' }: { task: Asking; className?: string }) {
  const tr = useT();
  const owed = task.owedAnswers ?? [];
  if (owed.length === 0) return null;
  const said = owed.length === 1 ? tr('board.review.answered', { answer: owed[0]!.answer }) : tr('board.review.answeredMany', { n: owed.length });
  const when = tr(isAgentWorking(task.dispatchState) ? 'board.review.readAtTurnEnd' : 'board.review.readAtStart');
  return <p data-testid="card-owed-answers" className={`break-words text-compact leading-4 text-app-text-secondary ${className}`}>{said} {when}</p>;
}

/** What the agent is doing while its card asks: the system reads it off the turn, nobody declares it. In review it has delivered. */
export function AgentNow({ task, stopped }: { task: Asking; stopped: boolean }) {
  const tr = useT();
  // Stopped on the question needs no line: «Up to you» says it. Going on meanwhile is the news.
  const word = task.status === 'in_progress' && !stopped && isAgentWorking(task.dispatchState) ? 'board.review.agentGoesOn' : null;
  return (
    <>
      <OwedAnswers task={task} className="mt-1.5" />
      {word && <p data-testid="card-agent-now" className="mt-1.5 text-compact leading-4 text-app-text-secondary">{tr(word)}</p>}
    </>
  );
}
