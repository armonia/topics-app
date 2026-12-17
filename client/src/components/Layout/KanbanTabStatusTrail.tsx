import { BoardStatusTrail } from '../Board/BoardStatusTrail';
import { useProjectStatusCounts } from './BoardTabCounts';

/** The per-column numbers on a project's board tab (LAYOUT-USAB-10), drawn by the bar only when it has room. */
export function KanbanTabStatusTrail({ projectPath }: { projectPath: string }) {
  return <BoardStatusTrail counts={useProjectStatusCounts(projectPath)} testId="tab-board-status-counts" />;
}
