/**
 * The default session profile: engine and main model, effort, Fast and the
 * model sub-agents are delegated to. Two modes on one component:
 *
 * - global (no `projectId`): reads and writes the app settings, where the
 *   delegation model is the long-standing `taskSubagentModel`;
 * - project (`projectId`): writes the project's override, and the empty
 *   choice of each row reads «follows global: <value>» so the inherited value
 *   stays visible.
 *
 * The model list is the selector's own catalog (`buildModelCatalog` with
 * `onlyProvider`), the same rows `ProviderDefaultModel` shows.
 */
import { useMemo, useState } from 'react';
import { useT } from '../../hooks/useT';
import { useAppSettingsPatch } from '../../hooks/useAppSettingsPatch';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { useSessionDefaults, invalidateSessionDefaults, primeSessionDefaults } from '../../hooks/useSessionDefaults';
import { sessionDefaultsApi } from '../../lib/api';
import { modelDisplayLabel } from '../../lib/modelLabel';
import { EFFORT_TIERS } from '../../lib/effortTiers';
import { buildModelCatalog } from '../Shared/ModelSelector/useModelCatalog';
import { SUBAGENT_MODELS } from '../../../../shared/subagent-models';
import type { SessionDefaults } from '../../../../shared/session-defaults';
import type { ProvidersSnapshot } from '../../types';
import { SettingSelect } from './SettingSelect';
import { ToggleRow } from './ToggleRow';
import { usePageRows } from '../Shared/rowLook';
import { fromApp, toApp } from './sessionDefaultsMapping';
import { DANGER_TEXT } from '../../lib/popoverStyles';

/** `inherit` is «no choice», drawn as the empty row; the rest are what the server accepts. */
const DELEGATION_CHOICES = SUBAGENT_MODELS.filter((m) => m !== 'inherit');
const ON = 'on';
const OFF = 'off';

const capitalize = (s: string) => s[0].toUpperCase() + s.slice(1);

function modelOptions(snapshot: ProvidersSnapshot | null, provider: string | null, value: string | null) {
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

export function SessionDefaultsSection({ projectId }: { projectId?: string | null }) {
  const t = useT();
  const app = useAppSettingsPatch();
  const view = useSessionDefaults(projectId ?? null);
  const { snapshot } = useProvidersSnapshot();
  const [projectError, setProjectError] = useState(false);
  const isProject = !!projectId;
  const page = usePageRows();

  // Global mode reads the settings it writes; project mode reads its own layer
  // and shows the global one as what an empty row inherits.
  const own: SessionDefaults = isProject ? (view.project ?? fromApp(null)) : fromApp(app.settings);
  const inherited = view.app;

  const write = async (patch: Partial<SessionDefaults>) => {
    if (!projectId) {
      await app.patch(toApp(patch));
      invalidateSessionDefaults();
      return;
    }
    setProjectError(false);
    try {
      primeSessionDefaults(projectId, await sessionDefaultsApi.updateProject(projectId, patch));
    } catch {
      setProjectError(true);
    }
  };

  const entries = useMemo(() => snapshot?.providers ?? [], [snapshot]);
  const providerLabel = (name: string) => entries.find((e) => e.name === name)?.label ?? name;
  const providerOptions = entries.map((e) => ({ value: e.name, label: e.label ?? e.name }));
  if (own.provider && !entries.some((e) => e.name === own.provider)) providerOptions.push({ value: own.provider, label: own.provider });

  // The model list belongs to the engine in force for this row: its own, or the inherited one.
  const engine = own.provider ?? (isProject ? inherited.provider : null);
  const models = modelOptions(snapshot, engine, own.model);
  const engineTier = engine ? entries.find((e) => e.name === engine)?.effortTier ?? null : null;

  const empty = (fallback: string, inheritedValue: string | null) =>
    isProject ? t('sessionDefaults.follows', { value: inheritedValue ?? fallback }) : fallback;
  const auto = t('sessionDefaults.auto');
  const effortAuto = engineTier ? `${auto} (${engineTier})` : auto;
  const fastWord = (v: boolean | null) => t(v ? 'sessionDefaults.on' : 'sessionDefaults.off');

  const rows = (
    <>
      <SettingSelect
        setting="defaultProvider"
        label={t('sessionDefaults.provider')}
        value={own.provider}
        autoLabel={empty(auto, inherited.provider ? providerLabel(inherited.provider) : null)}
        options={providerOptions}
        // A model belongs to one engine: changing engine drops it.
        onChange={(v) => { void write({ provider: v, model: null }); }}
      />
      <SettingSelect
        setting="defaultModel"
        label={t('sessionDefaults.model')}
        value={own.model}
        disabled={!engine}
        autoLabel={empty(auto, inherited.model ? modelDisplayLabel(inherited.model) : null)}
        options={models}
        onChange={(v) => { void write({ model: v }); }}
      />
      <SettingSelect
        setting="effort"
        label={t('sessionDefaults.effort')}
        value={own.effort}
        autoLabel={empty(effortAuto, inherited.effort)}
        options={EFFORT_TIERS.map((tier) => ({ value: tier, label: tier }))}
        onChange={(v) => { void write({ effort: v }); }}
      />
      {isProject ? (
        <SettingSelect
          label={t('sessionDefaults.fast')}
          hint={t('sessionDefaults.fast.hint')}
          value={own.fast === null ? null : own.fast ? ON : OFF}
          autoLabel={empty(fastWord(null), fastWord(inherited.fast))}
          options={[{ value: ON, label: fastWord(true) }, { value: OFF, label: fastWord(false) }]}
          onChange={(v) => { void write({ fast: v === null ? null : v === ON }); }}
        />
      ) : (
        <ToggleRow
          setting="fast"
          label={t('sessionDefaults.fast')}
          description={t('sessionDefaults.fast.hint')}
          value={!!own.fast}
          onChange={(v) => { void write({ fast: v || null }); }}
        />
      )}
      <SettingSelect
        setting="subagentModel"
        label={t('sessionDefaults.subagent')}
        hint={t('sessionDefaults.subagent.hint')}
        value={own.subagentModel}
        autoLabel={empty(t('sessionDefaults.profile'), inherited.subagentModel ? capitalize(inherited.subagentModel) : null)}
        options={DELEGATION_CHOICES.map((m) => ({ value: m, label: capitalize(m) }))}
        onChange={(v) => { void write({ subagentModel: v }); }}
      />
    </>
  );
  // On the Settings page the group around it has the title: these are its rows.
  if (page) return <div data-testid="session-defaults" className="divide-y divide-app-border">{rows}{app.error && <p role="alert" className={`px-3.5 py-2 text-compact ${DANGER_TEXT}`}>{t('sessionDefaults.saveFailed')}</p>}</div>;
  return (
    <section data-testid={isProject ? 'session-defaults-project' : 'session-defaults'} className="space-y-1">
      <h3 className="text-compact font-semibold text-app-text">{t('sessionDefaults.title')}</h3>
      <p className="text-mini text-app-text-muted">{t(isProject ? 'sessionDefaults.projectHint' : 'sessionDefaults.hint')}</p>
      {rows}
      {(isProject ? projectError : app.error) && (
        <p role="alert" className={`text-mini ${DANGER_TEXT}`}>{t('sessionDefaults.saveFailed')}</p>
      )}
    </section>
  );
}
