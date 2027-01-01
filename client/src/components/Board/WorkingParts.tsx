import '../../lib/i18n-board-words';
import { useId, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { SectionHead } from './ReviewSections';

/**
 * IN PROGRESS, IN THE SAME TWO PARTS AS REVIEW while a card in it asks: what is up to you on top, then the ones that go
 * on. With nothing asked the column is one list, as ever: two headings over a list nobody has to read would be noise.
 */
export function WorkingParts({ yours, yoursTotal, movingCount, renderCard, lead, children }: {
  yours: readonly BoardTask[];
  /** The things asked, not the cards: one card can ask two. */
  yoursTotal: number;
  movingCount: number;
  renderCard: (card: BoardTask) => ReactNode;
  /** The column's head (the open goals): below what is asked, so that is seen without scrolling. */
  lead?: ReactNode;
  /** The cards that go on: the column's own list. */
  children: ReactNode;
}) {
  const tr = useT();
  const uid = useId();
  if (yours.length === 0) return <>{children}</>;
  return (
    <div className="space-y-4" data-testid="working-sections">
      <section aria-labelledby={`${uid}-yours`} data-testid="working-yours" className="space-y-2">
        <SectionHead id={`${uid}-yours`} title={tr('board.review.yours')} count={yoursTotal} countTestId="working-yours-count" />
        {yours.map(renderCard)}
      </section>
      {lead}
      {movingCount > 0 && (
        <section aria-labelledby={`${uid}-moving`} data-testid="working-moving" className="space-y-2">
          <SectionHead id={`${uid}-moving`} title={tr('board.review.moving')} count={movingCount} countTestId="working-moving-count" />
          {children}
        </section>
      )}
    </div>
  );
}
