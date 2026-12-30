/**
 * ONE column holding the tasks of every status («Columns: one»). Each card
 * says where it stands with a small status chip above it, since the column
 * header can no longer say it. Inside a project lane the lane's own card is
 * the frame; on the flat board the column draws its own, capped to the
 * reading width like the list view.
 *
 * Dragging is off here on purpose: a column that holds every status has no
 * target to move a card to, and reordering inside one mixed list would write an
 * order the split board never shows. A click still opens the card.
 */
import type { WorkflowColumn } from '../../../../shared/workflow';
import { columnOfTask } from '../../../../shared/workflow';
import { STATUS_LABEL, type BoardTask } from '../../lib/board';
import { StatusIcon } from './atoms';
import { Card, type ColumnProps } from './Card';
import { COLUMN_FRAME, COLUMN_WIDTH } from './boardGeometry';
import { DraftCard } from './DraftCard';
import { useCardRenderer } from './useCardRenderer';

/** A status column's props (the merged one ignores the ones that name a status or a drop target) plus the columns its chips name. */
export type MergedColumnProps = ColumnProps & { columns: readonly WorkflowColumn[] };

function StatusChip({ task, columns, bare }: { task: BoardTask; columns: readonly WorkflowColumn[]; /** The icon alone, beside a card that is one line. */ bare: boolean }) {
  const column = columnOfTask(columns, task);
  const label = column && column.id !== column.base ? column.label : STATUS_LABEL[task.status];
  return (
    <span
      data-testid="merged-status-chip" data-status={task.status} title={bare ? label : undefined}
      className={bare ? 'shrink-0' : "mb-1 inline-flex items-center gap-1 rounded bg-black/5 dark:bg-white/10 px-1.5 text-mini leading-4 text-app-text-secondary"}
    ><StatusIcon status={task.status} className="h-3 w-3" />{!bare && label}</span>
  );
}

export function MergedColumn({ tasks, columns, draft, lead, inLane = false, ...input }: MergedColumnProps) {
  const renderCard = useCardRenderer({ ...input, dragDisabled: true }, Card);
  if (tasks.length === 0 && !draft && !lead) return null;
  const titles = input.density === 'title';
  return (
    <div
      data-testid="kanban-column-merged" data-lane-column={inLane || undefined}
      className={inLane ? 'flex flex-col' : `${COLUMN_FRAME} ${COLUMN_WIDTH.list}`}
    >
      <div className={`flex flex-col ${titles ? 'gap-1' : 'gap-2'} ${inLane ? '' : 'px-2 py-2'}`}>
        {lead}
        {draft && <DraftCard draft={draft} />}
        {tasks.map((t) => (
          <div key={t.id} className={titles ? 'flex min-w-0 items-center gap-2 [&>[data-task-card]]:min-w-0 [&>[data-task-card]]:flex-1' : 'min-w-0'}>
            <StatusChip task={t} columns={columns} bare={titles} />
            {renderCard(t)}
          </div>
        ))}
      </div>
    </div>
  );
}
