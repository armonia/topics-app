/** Shared by the Run-in-Topics band and its hosts, outside the component file
 *  so fast refresh keeps working on `RoutingBand`. */
import type { ProvidersSnapshot } from '../../../types';
import { topicsRoute, type TopicsRoute, type TopicsRouteScope } from '../../../../../shared/task-coding-models';
import type { AiExecutionSelection } from './useModelCatalog';

/** The active ink: 4.5:1 on the popover in both themes (revision §4.4). */
export const ACTIVE_INK = 'text-blue-800 dark:text-blue-300';

export function routeOf(enabled: boolean, selection: AiExecutionSelection, snapshot: ProvidersSnapshot | null, scope: TopicsRouteScope): TopicsRoute {
  return topicsRoute(enabled, { provider: selection.provider ?? snapshot?.defaultProvider ?? null, model: selection.model }, snapshot, scope);
}
