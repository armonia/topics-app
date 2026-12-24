import { modelDisplayLabel } from '../../lib/modelLabel';
import type { ProvidersSnapshot } from '../../types';
import { buildModelCatalog } from '../Shared/ModelSelector/useModelCatalog';

/** The models of one provider as the rows of a select: the selector's own catalogue, plus the stored value when it is no longer in it. */
export function modelOptions(snapshot: ProvidersSnapshot | null, provider: string | null, value: string | null) {
  if (!provider) return [];
  const groups = buildModelCatalog(snapshot, 'chat', { provider: value ? provider : null, model: value }, { onlyProvider: provider });
  const ids = new Map<string, string>();
  for (const group of groups) {
    for (const row of [...group.rows, ...group.older]) {
      if (!row.model) continue;
      ids.set(row.model, row.label);
      if (row.longModel) ids.set(row.longModel, `${row.label} · 1M`);
    }
  }
  if (value && !ids.has(value)) ids.set(value, modelDisplayLabel(value));
  return [...ids].map(([v, label]) => ({ value: v, label }));
}
