import '../../lib/i18n-settings-words';
import { useEffect, useState } from 'react';
import { ToggleRow } from './ToggleRow';
import { usePageRows } from '../Shared/rowLook';
import { TextField } from '../../ui/primitives/Field';
import { apiFetch } from '../../lib/shell/net';
import { useT } from '@/hooks/useT';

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
  const [draft, setDraft] = useState('');
  useEffect(() => {
    let live = true;
    apiFetch('/api/readable-view/settings')
      .then((r) => (r.ok ? (r.json() as Promise<ServerSettings>) : null))
      .then((s) => { if (live && s) { setSettings(s); setDraft(s.model); } })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);
  const save = (patch: Partial<ServerSettings>) => {
    setSettings((cur) => (cur ? { ...cur, ...patch } : cur));
    void apiFetch('/api/readable-view/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).catch(() => undefined);
  };
  if (!settings) return null;
  return (
    <div className={page ? undefined : 'border-t border-app-border pt-2'}>
      <ToggleRow
        setting="readable"
        label={tr('settings.readableView.label')}
        description={tr('settings.readableView.blurb')}
        value={settings.fallbackEnabled}
        onChange={(v) => save({ fallbackEnabled: v })}
      />
      {settings.fallbackEnabled && (
        <TextField
          testId="readable-view-model"
          ariaLabel={tr('settings.readableView.model')}
          placeholder="claude-haiku-5-5"
          value={draft}
          onChange={setDraft}
          onBlur={() => { if (draft.trim() !== settings.model) save({ model: draft.trim() }); }}
          className={page ? 'mx-3.5 mb-3' : 'mt-1'}
        />
      )}
    </div>
  );
}
