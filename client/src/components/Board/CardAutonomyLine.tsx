/**
 * How many of this board's cards reached `done` on their own in the last 7 days
 * (KANBAN-AUTONOMY-01). The server counts; a card with an unsigned step is shown
 * apart and never as "on its own". A read that fails says so instead of a zero.
 */
import { useEffect, useState } from 'react';
import { boardApi, type CardAutonomyTotals } from '../../lib/board';
import { useT } from '../../hooks/useT';

/** Presentational part: no fetch, so it renders the same on the server and in tests. */
export function CardAutonomyText({ totals }: { totals: CardAutonomyTotals | null | 'failed' }) {
  const tr = useT();
  const text = totals === null ? tr('board.settings.autonomy.loading')
    : totals === 'failed' ? tr('board.settings.autonomy.failed')
    : totals.total === 0 ? tr('board.settings.autonomy.empty')
    : tr('board.settings.autonomy.line', { alone: totals.alone, total: totals.total, person: totals.person, chat: totals.chat, unattributed: totals.unattributed });
  return <p className="text-mini text-app-text-secondary" data-testid="card-autonomy" title={tr('board.settings.autonomy.title')}>{text}</p>;
}

export function CardAutonomyLine({ projectId }: { projectId: string }) {
  const [totals, setTotals] = useState<CardAutonomyTotals | null | 'failed'>(null);
  useEffect(() => {
    let alive = true;
    boardApi.cardAutonomy(projectId)
      .then((r) => { if (alive) setTotals(r); })
      .catch(() => { if (alive) setTotals('failed'); });
    return () => { alive = false; };
  }, [projectId]);
  return <CardAutonomyText totals={totals} />;
}
