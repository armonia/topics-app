import '../../../lib/i18n-board-words';
/** The two pages of the board: what waits for you, and every card. */
import { useT } from '../../../hooks/useT';
import { SegmentedControl } from '../../Shared/Segmented';
import type { BoardPage } from './useBoardPage';

export type { BoardPage };

export function PageSwitch({ page, onPage }: { page: BoardPage; onPage: (next: BoardPage) => void }) {
  const tr = useT();
  return (
    <SegmentedControl
      testId="board-page" value={page} onChange={onPage} ariaLabel={tr('board.forYou.pages')}
      // As tall as the bar's other controls with a pointer (KANBAN-12); a finger keeps its 44.
      className="[@media(pointer:fine)]:[&_button]:min-h-5"
      options={[{ value: 'foryou', label: tr('board.forYou.title') }, { value: 'all', label: tr('board.forYou.allCards') }]}
    />
  );
}
