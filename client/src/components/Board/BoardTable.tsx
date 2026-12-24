/**
 * The board's TABLE view: every card one dense row, so the whole board reads
 * in a line each. One sticky header sorts (a click flips the column); with a
 * grouping on, each group is a block of rows under the same header and the
 * same grid template, so the cells line up across groups. A click on a row
 * opens the task drawer, like a card does.
 */
import '../../lib/i18n-board-words';
import { ArrowDown, ArrowUp, ClipboardList, Copy, GitBranch, GitPullRequest, Link as LinkIcon, MessageSquare, SquareKanban, type LucideIcon } from 'lucide-react';
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { WorkflowColumn } from '../../../../shared/workflow';
import { columnOfTask } from '../../../../shared/workflow';
import { formatProjectFamilyLabel, projectFamilyLabel } from '../../../../shared/project-family';
import { useT } from '../../hooks/useT';
import { STATUS_LABEL, boardApi, type BoardTask } from '../../lib/board';
import { buildTaskLink } from '../../lib/openTaskLink';
import { useCopyWithToast } from '../Shared/ObjectMenu';
import { WithObjectMenu } from '../Shared/WithObjectMenu';
import { StatusIcon } from './atoms';
import { taskWaitsOnPerson } from './boardLanes';
import { COLUMNS_ROW_LIST } from './boardGeometry';
import { DEFAULT_TABLE_SORT, nextTableSort, sortTableTasks, tableLayout, type TableSort, type TableSortKey } from './boardTableModel';
import type { GroupKey, GroupNode } from './boardGrouping';
import { PRIORITY_DOT, PRIORITY_LABEL } from './constants';
import { DraftCard } from './DraftCard';
import { taskCopyText } from './format';
import type { DraftPreview } from './draftPreview';
import { GroupedBoard } from './GroupedBoard';
import { OriginChipView } from './OriginChipView';
import { ownerChip } from './ownerChip';
import { ProjectGlyph } from './ProjectGroupHeader';
import { UpdatedAgo } from './UpdatedAgo';

/** A cell's box; `flex` (always shown) or the layout's `extra` (shown once the pane is wide) is added by the caller. */
const CELL = 'min-w-0 items-center gap-1.5 px-2';
/** Hover and keyboard focus of a clickable strip, from the theme's tokens (DESIGN.md). */
const INTERACTIVE = 'transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:bg-app-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60';

export interface BoardTableProps {
  /** The cards the filters and the Done toggle let through, in board order. */
  tasks: readonly BoardTask[];
  columns: readonly WorkflowColumn[];
  /** The group tree, empty when the table is not grouped. */
  groups: readonly GroupNode[];
  levels: readonly GroupKey[];
  collapsed: ReadonlySet<string>;
  onToggle: (path: string) => void;
  nameById: ReadonlyMap<string, string>;
  pathById: ReadonlyMap<string, string>;
  /** Child board id → parent board id, merged (accorpa) links only — the row's own project cell says «Sito Armonia · Nuvola», the group header (already the parent) is untouched. */
  parentOf: ReadonlyMap<string, string>;
  labelOf: (level: GroupKey, key: string) => string;
  draftAbove?: DraftPreview;
  /** The global board shows the project of each card. */
  showProject: boolean;
  personName: string | null;
  onOpen: (id: string) => void;
}

/** The label a column carries: the plain statuses speak the app's own words, a stage its name. */
function columnLabel(column: WorkflowColumn): string {
  return column.id === column.base ? STATUS_LABEL[column.base] : column.label;
}

export function BoardTable({ tasks, columns, groups, levels, collapsed, onToggle, nameById, pathById, parentOf, labelOf, draftAbove, showProject, personName, onOpen }: BoardTableProps) {
  const tr = useT();
  const [sort, setSort] = useState<TableSort>(DEFAULT_TABLE_SORT);
  const layout = tableLayout(showProject);
  const ctx = useMemo(
    () => ({ columns, personName, projectName: (id: string) => nameById.get(id) ?? id }),
    [columns, personName, nameById],
  );
  const grouped = levels.length > 0;
  const copy = useCopyWithToast();
  // «Copy task» copies what the board card's menu copies (title + description).
  // A list task carries only a preview of the description: read the whole one
  // first, as the card does, rather than copy a cut text.
  const copyTask = async (task: BoardTask): Promise<void> => {
    let description = task.description;
    if (description === null && task.descriptionPreview) {
      try { description = (await boardApi.get(task.projectId, task.id)).task.description; } catch { /* copy the title alone */ }
    }
    await copy(taskCopyText({ text: task.text, description: description ?? null }));
  };
  const sortedAll = useMemo(() => (grouped ? [] : sortTableTasks(tasks, sort, ctx)), [grouped, tasks, sort, ctx]);

  // `NarrowIcon`: a column that is one icon wide on a narrow pane says its name with that icon, the words come back once there is room.
  const header = (key: TableSortKey, label: string, extra: boolean, NarrowIcon?: LucideIcon) => {
    const on = sort.key === key;
    const Arrow = sort.dir === 'asc' ? ArrowUp : ArrowDown;
    return (
      <div role={grouped ? undefined : 'columnheader'} aria-sort={grouped ? undefined : on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'} className={`min-w-0 ${extra ? layout.extra : 'flex'}`}>
        <button
          type="button" data-testid={`board-table-sort-${key}`} onClick={() => setSort((s) => nextTableSort(s, key))}
          title={tr('board.table.sortBy', { col: label })} aria-label={NarrowIcon ? label : undefined}
          className={`flex h-7 min-w-0 flex-1 items-center gap-1 px-2 text-left text-mini font-medium ${INTERACTIVE} ${on ? 'text-app-text' : 'text-app-text-secondary'}`}
        >
          {NarrowIcon && <NarrowIcon className={`h-3.5 w-3.5 shrink-0 ${layout.narrowOnly}`} aria-hidden="true" />}
          <span className={`truncate ${NarrowIcon ? layout.wideOnly : ''}`}>{label}</span>
          {on && <Arrow className={`h-3 w-3 shrink-0 ${NarrowIcon ? layout.wideOnly : ''}`} aria-hidden="true" />}
        </button>
      </div>
    );
  };

  const row = (task: BoardTask): ReactNode => {
    const column = columnOfTask(columns as WorkflowColumn[], task);
    const chip = ownerChip(task, tr, personName);
    const ownerName = chip.label || tr(`board.owner.${chip.kind}`);
    const waits = taskWaitsOnPerson(task);
    const prUrl = task.checksCi?.prUrl;
    const projectName = formatProjectFamilyLabel(projectFamilyLabel(task.projectId, parentOf, (id) => nameById.get(id) ?? id));
    // A div, not a button: a button's children are presentational, so its cells would vanish for a screen reader, and `row` is no role a button may take.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(task.id); } };
    // The row mirrors the board card's menu with the verbs the table holds: open
    // the card, copy it, copy its deep-link. «Open session» needs the pane's
    // `onOpenTopic`, which the table is not given.
    return (
      <WithObjectMenu
        key={task.id}
        label={task.text}
        testId="board-table-row-menu"
        items={[
          { id: 'open', label: tr('board.task.openCard'), title: tr('board.task.openCardTitle'), icon: ClipboardList, run: () => onOpen(task.id) },
          { id: 'copy-task', label: tr('board.card.copyTask'), icon: Copy, run: () => copyTask(task) },
          { id: 'copy-link', label: tr('board.task.copyLink'), icon: LinkIcon, run: () => copy(buildTaskLink(task.id, task.text)) },
        ]}
      >{(menuTarget) => (
      <div
        {...menuTarget}
        role="row" tabIndex={0} data-testid="board-table-row" data-task-id={task.id} data-status={task.status}
        onClick={() => onOpen(task.id)} onKeyDown={onKey}
        className={`grid h-8 w-full cursor-pointer items-center text-left text-compact leading-4 text-app-text md:text-mini ${INTERACTIVE} ${layout.grid}`}
      >
        <span role="cell" data-col="status" className={`flex ${CELL}`} title={column ? columnLabel(column) : task.status}>
          <StatusIcon status={task.status} />
          <span className="truncate text-app-text-secondary">{column ? columnLabel(column) : STATUS_LABEL[task.status]}</span>
        </span>
        {showProject && <span role="cell" data-col="project" className={`flex ${CELL} text-app-text-secondary`} title={projectName}>
          <ProjectGlyph projectId={task.projectId} path={pathById.get(task.projectId)} />
          <span className={`truncate ${layout.wideOnly}`}>{projectName}</span>
        </span>}
        <span role="cell" data-col="title" className={`flex ${CELL}`} title={task.text}>
          {waits && <span data-testid="board-table-waiting" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" title={tr('board.table.waitsOnYou')} />}
          <span className="truncate">{task.text}</span>
        </span>
        <span role="cell" data-col="owner" className={`${CELL} ${layout.extra}`}>
          {/* The card's own owner chip, always with its name: the column is there to read who. Not a door to the chat here, a click on the row opens the task. */}
          <OriginChipView chip={{ ...chip, label: ownerName, openTopicId: null }} />
        </span>
        <span role="cell" data-col="priority" className={`${CELL} ${layout.extra} text-app-text-secondary`} title={PRIORITY_LABEL[task.priority] ?? String(task.priority)}>
          <span className={`h-2 w-2 shrink-0 rounded-full ${PRIORITY_DOT[task.priority] ?? PRIORITY_DOT[2]}`} />
          <span className="truncate">{PRIORITY_LABEL[task.priority] ?? task.priority}</span>
        </span>
        <span role="cell" data-col="updated" className={`flex ${CELL} whitespace-nowrap text-mini text-app-text-secondary`} title={new Date(task.updatedAt).toLocaleString()}>
          <UpdatedAgo iso={task.updatedAt} />
        </span>
        <span role="cell" data-col="links" className={`${CELL} ${layout.extra} text-app-text-secondary`}>
          {task.assignedTopicId && <span title={tr('board.table.chat')}><MessageSquare className="h-3.5 w-3.5" aria-label={tr('board.table.chat')} /></span>}
          {task.deliveryBranch && <span title={task.deliveryBranch}><GitBranch className="h-3.5 w-3.5" aria-label={task.deliveryBranch} /></span>}
          {prUrl && <span title={tr('board.table.pr')}><GitPullRequest className="h-3.5 w-3.5" aria-label={tr('board.table.pr')} /></span>}
        </span>
      </div>
      )}</WithObjectMenu>
    );
  };

  // Grouped, each leaf is its own table (the group headers between them are no rows): a sticky header bar, then one box per leaf.
  // Flat, ONE box holds the header and the rows, like the app's other tables (`Views/TableView`).
  // An empty leaf (the composer's ghost lane) draws nothing rather than an empty bordered box.
  const BOX = 'rounded border border-app-border bg-surface';
  const rows = (list: readonly BoardTask[], label?: string): ReactNode => list.length === 0 ? null : (
    <div role={grouped ? 'table' : 'rowgroup'} aria-label={label} className={`flex flex-col divide-y divide-app-border ${grouped ? `overflow-hidden ${BOX}` : ''}`}>
      {list.map(row)}
    </div>
  );
  const renderLeaf = (node: GroupNode) => rows(sortTableTasks(node.tasks, sort, ctx), tr('board.view.table'));

  // `overflow-clip`, not `hidden`: it rounds the corners without making the box a scroll container, so the header stays sticky.
  const headerRow = (
    <div role={grouped ? undefined : 'row'} className={`sticky top-0 z-10 grid shrink-0 items-center bg-app-inset ${grouped ? `overflow-clip ${BOX}` : 'border-b border-app-border'} ${layout.grid}`}>
      {header('status', tr('board.table.col.status'), false)}
      {showProject && header('project', tr('board.table.col.project'), false, SquareKanban)}
      {header('title', tr('board.table.col.title'), false)}
      {header('owner', tr('board.table.col.owner'), true)}
      {header('priority', tr('board.table.col.priority'), true)}
      {header('updated', tr('board.table.col.updated'), false)}
      <div role={grouped ? undefined : 'columnheader'} className={`h-7 min-w-0 ${layout.extra}`} aria-label={grouped ? undefined : tr('board.table.col.links')} />
    </div>
  );
  const empty = tasks.length === 0 && !draftAbove && (
    <div data-testid="board-table-empty" className="px-2 py-6 text-center text-compact text-app-text-secondary">{tr('board.table.empty')}</div>
  );

  return (
    <div data-testid="board-table" className={`${COLUMNS_ROW_LIST} @container`}>
      {grouped ? <>
        {headerRow}
        <GroupedBoard
          groups={groups} levels={levels} columns={columns} showColumnCounts={false} wide={false}
          collapsed={collapsed} onToggle={onToggle} nameById={nameById} pathById={pathById} labelOf={labelOf}
          draftAbove={draftAbove} renderLeaf={renderLeaf}
        />
        {empty}
      </> : <>
        {draftAbove && <div className="shrink-0"><DraftCard draft={draftAbove} /></div>}
        <div role="table" aria-label={tr('board.view.table')} className={`flex shrink-0 flex-col overflow-clip ${BOX}`}>
          {headerRow}
          {rows(sortedAll)}
          {empty}
        </div>
      </>}
    </div>
  );
}
