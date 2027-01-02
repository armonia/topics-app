import { AlertTriangle, ListTree, UserRound } from 'lucide-react';
import { STATUS_LABEL, subtaskWorkChip, type BoardTask } from '../../lib/board';
import { STATUS_CHIP } from '../../lib/statusVisual';
import { useT } from '../../hooks/useT';
import { checklistWindow } from './checklistWindow';
import { StatusIcon } from './atoms';
import type { OpenTask } from './constants';
import '../../lib/i18n-card-words';

const MOST_PIPS = 10;

/** One square per step, full when it is done: work, counted apart from time. Past ten they are a texture, and the figures say it. */
function StepPips({ done, total }: { done: number; total: number }) {
  if (total > MOST_PIPS) return null;
  return (
    <span aria-hidden="true" className="inline-flex gap-0.5">
      {Array.from({ length: total }, (_, i) => <span key={i} data-pip={i < done ? 'done' : 'open'} className={`size-1.5 rounded-xs border border-current ${i < done ? 'bg-current' : 'opacity-60'}`} />)}
    </span>
  );
}

/**
 * The steps of a card: how many wait for approval and the checklist itself.
 * Not drawn on a compact card, the caller decides that.
 *
 * THE CHECKLIST IS THE SAME IN EVERY COLUMN. It used to open only in review
 * and the other columns got a `3/7` chip instead: the same card changed shape
 * as it crossed a boundary. The steps are what a task IS, in todo as much as in
 * review. Max 5 rows, the rest behind "see all" (opens the drawer tree), and
 * WHICH five is not positional: see `checklistWindow.ts`. The compact
 * done/total chip stays as the fallback for a card whose children the list has
 * not handed over yet. It sits between the chips and the description: the chips
 * say how the card stands, the steps what it holds, the description what it
 * asks.
 */
export function CardSteps({ task, steps, onOpen }: { task: BoardTask; steps: BoardTask[]; onOpen: OpenTask }) {
  const tr = useT();
  // Which five, and how many stay folded: `checklistWindow` keeps the step
  // that has something to say instead of the step that happens to be first.
  const { shown, hidden } = checklistWindow(steps);
  return (
    <>
      {/* Steps waiting on a person, at any depth (`subtaskReviewCount`, from
          the server): the columns hold roots only, so a parent sitting in
          backlog is where a step in review says it. */}
      {(task.subtaskReviewCount ?? 0) > 0 && (
        <div className="mt-1">
          <span
            data-testid="card-subtasks-to-approve"
            title={tr('board.card.subtasksToApproveTitle', { n: task.subtaskReviewCount ?? 0 })}
            className="inline-flex items-center gap-1 rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5 text-compact leading-4 md:text-mini text-app-text-heading"
          ><ListTree className="h-3 w-3 shrink-0" aria-hidden />{tr('board.card.subtasksToApprove', { n: task.subtaskReviewCount ?? 0 })}</span>
        </div>
      )}
      {steps.length > 0 ? (
        <div className="mt-1 space-y-0.5" onClick={(e) => e.stopPropagation()}>
          {shown.map((s) => {
            // The only place a subtask shows on the BOARD: the columns list
            // roots only (`rootsOnly`), the checklist opens on the card in
            // Review. It is also the right moment to say it: that is where one
            // decides whether to approve, and a step "in progress" that nobody
            // is working on is exactly what keeps the task open.
            const work = subtaskWorkChip(s, tr);
            return (
            <button
              key={s.id}
              onClick={() => onOpen(s.id)}
              title={tr('board.card.openSubtaskTitle', { status: STATUS_LABEL[s.status] })}
              className="flex w-full items-center gap-1.5 rounded px-0.5 text-left hover:bg-black/5 dark:hover:bg-white/5"
            >
              <StatusIcon status={s.status} />
              <span className={`min-w-0 flex-1 truncate text-compact leading-4 ${s.status === 'done' ? 'text-app-text-muted line-through' : 'text-app-text-heading'}`}>{s.text}</span>
              {work && (work.kind === 'unattended' ? (
                <span
                  data-testid={`card-subtask-work-${s.id}`}
                  data-kind="unattended"
                  title={work.title}
                  className={`flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-mini ${STATUS_CHIP.danger}`}
                ><AlertTriangle className="h-2.5 w-2.5 shrink-0" /> {work.label}</span>
              ) : (
                <span
                  data-testid={`card-subtask-work-${s.id}`}
                  data-kind="parent-turn"
                  title={work.title}
                  className="flex shrink-0 text-app-text-muted"
                ><UserRound className="h-2.5 w-2.5" /></span>
              ))}
            </button>
            );
          })}
          {hidden > 0 && (
            <button
              onClick={() => onOpen(task.id)}
              title={tr('board.card.fullChecklistTitle')}
              className="px-0.5 text-compact leading-4 md:text-mini text-app-text-secondary hover:text-app-text"
            >+{hidden}… {tr('board.card.seeAll')}</button>
          )}
        </div>
      ) : task.subtaskCount > 0 ? (
        <div className="mt-1">
          <span
            title={tr('board.card.subtasksDone', { done: task.subtaskDoneCount, total: task.subtaskCount })}
            className="inline-flex items-center gap-1 rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5 text-compact leading-4 md:text-mini text-app-text-heading"
            data-testid="card-steps"
          ><ListTree className="h-3 w-3 shrink-0" aria-hidden /><StepPips done={task.subtaskDoneCount} total={task.subtaskCount} />{`${task.subtaskDoneCount} ${tr('meter.of')} ${task.subtaskCount}`}</span>
        </div>
      ) : null}
    </>
  );
}
