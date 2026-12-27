/**
 * Who had to step in on this board's cards finished in the last 7 days
 * (KANBAN-AUTONOMY-01). The server counts; a card with an unsigned step is shown
 * apart and never among those with no person. A read that fails says so instead
 * of a zero.
 */
import '../../lib/i18n-board-words';
import { useEffect, useState } from 'react';
import { boardApi, type CardAutonomyTotals } from '../../lib/board';
import { useT } from '../../hooks/useT';
import { useFieldHelp } from './useFieldHelp';

/** Presentational part: no fetch, so it renders the same on the server and in tests. */
export function CardAutonomyText({ totals }: { totals: CardAutonomyTotals | null | 'failed' }) {
  const tr = useT();
  const help = useFieldHelp(tr('board.settings.autonomy.name'), tr('board.settings.autonomy.title'));
  const text = totals === null ? tr('board.settings.autonomy.loading')
    : totals === 'failed' ? tr('board.settings.autonomy.failed')
    : totals.total === 0 ? tr('board.settings.autonomy.empty')
    : tr(totals.total === 1 ? 'board.settings.autonomy.lineOne' : 'board.settings.autonomy.line', { total: totals.total, noPerson: totals.noPerson, unattributed: totals.unattributed, person: totals.person });
  return (
    <div>
      <div className="flex items-center gap-1">
        <p className="min-w-0 text-mini text-app-text-secondary" data-testid="card-autonomy">{text}</p>
        {help.button}
      </div>
      {help.note}
    </div>
  );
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
