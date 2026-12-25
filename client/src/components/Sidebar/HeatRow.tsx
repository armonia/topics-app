/**
 * THE ONE SIGNAL OF A HOT COMPUTER, in the column (and so on the phone): a
 * single quiet line that opens the consumption view. Calm draws nothing.
 *
 * After ten minutes that the remedies have not been enough, it also asks the
 * owner what to do with the work that weighs most: the same choice their
 * channel offers.
 */
import { useState } from 'react';
import { ArrowUpRight, Thermometer } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { addCatalogue } from '@/lib/i18n';
import BRAKES_IT from '@/lib/i18n-brakes-it';
import BRAKES_EN from '@/lib/i18n-brakes-en';
import { WARNING_TEXT } from '@/lib/popoverStyles';
import { chooseForHeat, useHeatClock, useMachineHeat } from '@/state/machineHeat';
import { Button } from '@/ui/primitives/Button';
import { heatSignal, heatStuck } from '../../../../shared/machine-heat-words';

addCatalogue('it', BRAKES_IT);
addCatalogue('en', BRAKES_EN);

export function HeatRow() {
  const tr = useT();
  const heat = useMachineHeat();
  const now = useHeatClock(heat);
  const [failed, setFailed] = useState(false);
  if (heat.level === 0) return null;
  const choose = (choice: 'pause' | 'leave') => { void chooseForHeat(choice).then((ok) => setFailed(!ok)); };
  return (
    <div className="mx-1.5 my-0.5">
      <button
        type="button"
        data-testid="sidebar-heat"
        title={tr('heat.open')}
        onClick={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'processes' } }))}
        className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-mini text-app-text-secondary hover:bg-app-hover coarse:min-h-11"
      >
        <Thermometer className={`h-3.5 w-3.5 shrink-0 ${WARNING_TEXT}`} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate" role="status">{heatSignal(heat, now, tr)}</span>
        <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
      </button>
      {heat.stuckSince !== null && (
        <div data-testid="sidebar-heat-choice" className="px-2 pb-1 pt-0.5 text-mini leading-snug text-app-text-muted">
          <p>{failed ? tr('heat.choiceFailed') : heatStuck(heat, now, tr)}</p>
          {heat.cause && (
            <div className="mt-1 flex gap-1.5">
              <Button variant="outline" size="sm" testId="sidebar-heat-pause" className="coarse:h-11" onClick={() => choose('pause')}>{tr('heat.pause')}</Button>
              <Button variant="ghost" size="sm" testId="sidebar-heat-leave" className="coarse:h-11" onClick={() => choose('leave')}>{tr('heat.leave')}</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
