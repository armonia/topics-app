/**
 * The count in a column header (LAYOUT-USAB-11). With a filter on, a bare «0»
 * reads as an empty column while the column has work the filter hides: the
 * count then says both numbers, «0 of 4», and its tooltip names the filter.
 */
import { useT } from '../../hooks/useT';

export function ColumnCount({ testId, shown, total, filterName }: {
  testId: string;
  /** Cards the column shows. */
  shown: number;
  /** Cards the column has without the filter; absent = no filter is on. */
  total?: number;
  /** The filter's name, for the tooltip. */
  filterName?: string;
}) {
  const tr = useT();
  // A card pinned under the hand can be shown past the filter: only a column that hides work says so.
  const filtered = total !== undefined && total > shown;
  return (
    <span
      data-testid={testId}
      data-filtered={filtered || undefined}
      title={filtered && filterName ? tr('board.column.countFilteredTitle', { filter: filterName, shown, total }) : undefined}
      className="rounded bg-black/5 dark:bg-white/10 px-1.5 text-compact leading-4 tabular-nums text-app-text-secondary"
    >
      {filtered ? tr('board.column.countFiltered', { shown, total }) : shown}
    </span>
  );
}
