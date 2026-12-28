/**
 * Who answers the chat born from the new-tab field, worked out once for the
 * page: the row that names it changes at every key, and there it was worked out
 * again each time. By the rules the chat is born with: what was chosen here,
 * else outside a project the last choice made on any chat, else the profile.
 */
import { useMemo } from 'react';
import { picksOf, type ProviderSelection, type WhoAnswers } from '../lib/composerMemory';
import { resolveEffectiveProvider } from '../lib/effortTiers';
import { catalogModelLabel } from '../lib/modelLabel';
import { useProjectIdForPath } from './useProjectIdForPath';
import { useProvidersSnapshot } from './useProvidersSnapshot';
import { useSessionDefaults } from './useSessionDefaults';

export interface WhoWillAnswer {
  override: ProviderSelection | null;
  /** The engine with no model of its own, or the profile's. */
  engine?: string;
  effort: string | null;
  /** The model's name; absent until the engines are known. */
  name?: string;
  projectId: string | null;
}

export function useWhoAnswers(value: WhoAnswers, projectPath: string | undefined): WhoWillAnswer {
  const { snapshot } = useProvidersSnapshot();
  const projectId = useProjectIdForPath(projectPath);
  const { defaults } = useSessionDefaults(projectId);
  return useMemo(() => {
    // Every part asked for, so what was not touched comes back as it will be.
    const picks = picksOf({ model: value.model, effort: value.effort ?? null }, projectPath);
    const engine = picks?.only ?? defaults.provider ?? undefined;
    const by = engine ?? snapshot?.defaultProvider;
    const override = picks?.provider ?? (!picks?.only && defaults.model && by ? { provider: by, model: defaults.model } : null);
    const now = resolveEffectiveProvider(snapshot?.providers ?? [], override, engine);
    return {
      override, engine, projectId,
      effort: value.effort === undefined ? picksOf({ model: { provider: null } }, projectPath)?.effort ?? null : value.effort,
      name: now ? catalogModelLabel(snapshot, now.provider, now.model) : undefined,
    };
  }, [value, projectPath, projectId, defaults, snapshot]);
}
