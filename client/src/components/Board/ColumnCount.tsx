/**
 * The count in a column header: the column's TOTAL, closed cards left on the
 * server included, not how many are drawn, so paging Done never shortens its
 * history. The testid exists because here two numbers could be confused.
 *
 * With «For you» on (LAYOUT-USAB-11) a bare «0» read as an empty column while
 * the column had work the filter hides: the count then says both numbers,
 * «0 of 4», and its tooltip names the filter. It is the only filter whose
 * hidden cards the board counts per column.
 */
import { useT } from '../../hooks/useT';

export function ColumnCount({ testId, shown, total }: {
  testId: string;
  /** Cards the column shows. */
  shown: number;
  /** Cards the column has without «For you»; absent = the filter is off. */
  total?: number;
}) {
  const tr = useT();
  // A card pinned under the hand can be shown past the filter: only a column that hides work says so.
  const filtered = total !== undefined && total > shown;
  return (
    <span
      data-testid={testId}
      data-filtered={filtered || undefined}
      title={filtered ? tr('board.column.countFilteredTitle', { filter: tr('board.filters.forYou'), shown, total }) : undefined}
      className="rounded bg-black/5 dark:bg-white/10 px-1.5 text-compact leading-4 tabular-nums text-app-text-secondary"
    >
      {filtered ? tr('board.column.countFiltered', { shown, total }) : shown}
    </span>
  );
}
