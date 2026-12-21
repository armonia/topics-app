/**
 * The Run-in-Topics band (MSEL-07), on its own so a surface can place it
 * outside the model list: the selector draws it on top, the session profile
 * panel of the composer at its foot. Light on purpose: it is imported by the
 * eager composer chunk, while `ModelList` loads on demand.
 */
import { Route } from 'lucide-react';
import type { ProvidersSnapshot } from '../../../types';
import { topicsRoute, type TopicsRoute, type TopicsRouteScope } from '../../../../../shared/task-coding-models';
import { useT } from '../../../hooks/useT';
import { SEGNALE_ATTESA } from '../../Sidebar/chromeSignals';
import type { AiExecutionSelection } from './useModelCatalog';

/** The active ink: 4.5:1 on the popover in both themes (revision §4.4). */
export const ACTIVE_INK = 'text-blue-800 dark:text-blue-300';

export function routeOf(enabled: boolean, selection: AiExecutionSelection, snapshot: ProvidersSnapshot | null, scope: TopicsRouteScope): TopicsRoute {
  return topicsRoute(enabled, { provider: selection.provider ?? snapshot?.defaultProvider ?? null, model: selection.model }, snapshot, scope);
}

/** The Run-in-Topics band: a real switch, the whole band clicks, never disabled
 *  (neither position blocks anything), and the hint says what happens to the
 *  CURRENT choice, readable without hovering (MSEL-07). Two lines: the label
 *  on top, the route hint below. Active state: accent fill + ring (no border-l). */
export function RoutingBand({ enabled, route, engineLabel, onToggle }: {
  enabled: boolean;
  route: TopicsRoute;
  engineLabel: string;
  onToggle: () => void;
}) {
  const tr = useT();
  const through = enabled && route.via !== 'direct';
  const direct = enabled && route.via === 'direct' ? route : null;
  const hint = direct
    ? direct.reason === 'family' ? tr('ai.selector.route.direct.family', { engine: engineLabel })
      : direct.reason === 'model' ? tr('ai.selector.route.direct.model')
        : tr('ai.selector.route.direct.engineDown')
    : tr('ai.selector.routingLine');
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      data-testid="model-selector-routing"
      data-route={!enabled ? 'off' : through ? 'topics' : 'direct'}
      onClick={onToggle}
      className={`mx-1 mb-1 flex w-[calc(100%-0.5rem)] shrink-0 items-center gap-2.5 rounded-md px-2.5 py-1 coarse:min-h-11 coarse:py-3 text-left transition-colors ${
        through
          ? 'bg-primary/10 ring-1 ring-primary/30 ring-inset'
          : 'bg-app-inset ring-1 ring-transparent ring-inset'
      }`}
    >
      <Route
        className={`h-4 w-4 shrink-0 ${through ? ACTIVE_INK : 'text-app-text-secondary'}`}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        <span className={`block text-mini font-semibold leading-snug ${through ? ACTIVE_INK : 'text-app-text'}`}>
          {tr('ai.selector.routing')}
        </span>
        <span
          data-testid="model-selector-routing-line"
          // Under 768px the sheet's popover is darker (`--popover-bg` 88%), and
          // the secondary ink on the blue band fell to 4.48:1 (AC-34, axe).
          className={`block text-mini leading-snug ${direct ? SEGNALE_ATTESA : 'text-app-text-secondary max-md:text-app-text'}`}
        >
          {hint}
        </span>
      </span>
      {/* Toggle: 20x36px with a shadow on the thumb for depth */}
      <span
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${enabled ? 'bg-primary' : 'bg-app-border'}`}
        aria-hidden="true"
      >
        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${enabled ? 'translate-x-4' : 'translate-x-0.5'}`} />
      </span>
    </button>
  );
}
