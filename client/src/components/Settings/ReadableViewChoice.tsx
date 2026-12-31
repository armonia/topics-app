import '../../lib/i18n-settings-words';
import { useEffect, useState } from 'react';
import { modelDisplayLabel } from '../../lib/modelLabel';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { modelOptions } from './modelOptions';
import { SettingSelect } from './SettingSelect';
import { ToggleRow } from './ToggleRow';
import { usePageRows } from '../Shared/rowLook';
import { apiFetch } from '../../lib/shell/net';
import { announceSaved } from '../../lib/settingSaved';
import { useT } from '@/hooks/useT';

/** What the server uses when no model was chosen (`READABLE_VIEW_MODEL`). */
const NORMAL_MODEL = 'claude-haiku-5-5';

interface ServerSettings { fallbackEnabled: boolean; model: string }

/**
 * The switch (and the model) for the readable-view fallback: a cheap model that
 * lays out a tool result shape Topics has never seen, and phrases an unknown
 * tool name. It names which fields to show, never a value. Both live on the
 * server (`readable_view_settings`); empty model = the server default.
 */
export function ReadableViewChoice() {
  const tr = useT();
  const page = usePageRows();
  const [settings, setSettings] = useState<ServerSettings | null>(null);
  const { snapshot } = useProvidersSnapshot();
  useEffect(() => {
    let live = true;
    apiFetch('/api/readable-view/settings')
      .then((r) => (r.ok ? (r.json() as Promise<ServerSettings>) : null))
      .then((s) => { if (live && s) setSettings(s); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);
  const save = (patch: Partial<ServerSettings>) => {
    setSettings((cur) => (cur ? { ...cur, ...patch } : cur));
    void apiFetch('/api/readable-view/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).then(() => announceSaved('readable')).catch(() => undefined);
  };
  if (!settings) return null;
  return (
    <div className={page ? 'divide-y divide-app-border' : 'border-t border-app-border pt-2'}>
      <ToggleRow
        setting="readable"
        label={tr('settings.readableView.label')}
        description={tr('settings.readableView.blurb')}
        value={settings.fallbackEnabled}
        onChange={(v) => save({ fallbackEnabled: v })}
      />
      {settings.fallbackEnabled && (
        // The server asks the default provider, so its models are the ones that can answer.
        <SettingSelect
          label={tr('settings.readableView.modelRow')}
          value={settings.model || null}
          autoLabel={tr('settings.readableView.normal', { model: modelDisplayLabel(NORMAL_MODEL) })}
          options={modelOptions(snapshot, snapshot?.defaultProvider ?? null, settings.model || null)}
          onChange={(v) => save({ model: v ?? '' })}
        />
      )}
    </div>
  );
}
