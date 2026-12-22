import { Kanban } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { WorkCountChips } from './BoardTileCounts';
import { RowChip } from './RowCountChip';
import { workCountText } from './workCountText';

/**
 * The project's board, as a chip INSIDE the open project's row, on a second
 * line under the name: the board glyph and the numbers per state of work, read
 * through the hooks the project's board tab uses, so the chip and the tab say
 * the same. It replaces the Board sub-tab, a whole child row (LAYOUT-43).
 */
export function ProjectBoardChip({ projectPath, name, onOpen, onFill }: {
  projectPath: string;
  name: string;
  onOpen: () => void;
  onFill: boolean;
}) {
  const tr = useT();
  const counts = useBoardWorkCounts(projectPath, useBoardAttention(projectPath).count);
  const label = [tr('sidebar.projectBoard', { name }), ...counts.map((c) => workCountText(tr, c))].join(' · ');
  return (
    // Under a finger the chip is taller, and 44 wide even with no number in it.
    <RowChip label={label} onPress={onOpen} onFill={onFill} testId={`project-board-${name}`} className="flex-shrink-0 coarse:!h-7 coarse:min-w-11">
      <Kanban size={11} aria-hidden="true" className="flex-shrink-0" />
      <span aria-hidden="true" className="contents"><WorkCountChips counts={counts} onFill={onFill} /></span>
    </RowChip>
  );
}
