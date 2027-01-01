/**
 * What the registry reads, gathered once by the page: the app's own choices as
 * they are on screen, and the server's, read again whenever one is saved.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { NOTICE_TYPES } from '../../../../../shared/notice-routing';
import { useProvidersSnapshot } from '../../../hooks/useProvidersSnapshot';
import { appSettingsApi, type AppBehaviorSettings } from '../../../lib/api';
import { noticesApi } from '../../../lib/apiNotices';
import { joinSources, type ReadSource, type ReadState } from '../../../lib/readState';
import { loadSettings, saveSettings } from '../../../lib/settings';
import { announceSaved, onSaved, type SavedSource } from '../../../lib/settingSaved';
import { apiFetch } from '../../../lib/shell/net';
import { setNativePaneMemoryEvictionEnabled, useNativePaneMemoryEvictionEnabled } from '../../../state/nativePaneMemory';
import { modelOptions } from '../../Settings/modelOptions';
import { useSettingsPageState } from '../settingsPageContext';
import type { MediaRule, ModelCatalog, NoticesValues, ReadableSettings, SettingsValues } from './model';
import type { Writers } from './write';

/** A GET that throws on a refusal: `useSource` tells a read that failed from an empty one. */
async function askJson<T>(url: string): Promise<T> {
  const answer = await apiFetch(url);
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return await answer.json() as T;
}

async function putJson(url: string, body: unknown): Promise<void> {
  const answer = await apiFetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
}

const SOURCES = {
  app: () => appSettingsApi.get(),
  notices: async (): Promise<NoticesValues> => {
    const all = await noticesApi.list();
    return { types: Object.fromEntries(all.types.map((p) => [p.type, p])), ownSound: all.ownSound ?? null };
  },
  cleanup: async () => (await askJson<{ rule: MediaRule }>('/api/media-cleanup?only=rule')).rule,
  readable: () => askJson<ReadableSettings>('/api/readable-view/settings'),
};

/** One source of the server: its value, how the read went, and the way to ask again. */
function useSource<T>(source: SavedSource, read: () => Promise<T>) {
  const [value, setValue] = useState<T | null>(null);
  const [state, setState] = useState<ReadState>('reading');
  const reread = useCallback(() => read().then(
    (next) => { setValue(() => next); setState('ok'); },
    () => { setState('failed'); },
  ), [read]);
  useEffect(() => {
    void reread();
    return onSaved((saved) => { if (saved === source) void reread(); });
  }, [reread, source]);
  return { value, read: { state, reread } satisfies ReadSource };
}

export interface SettingsValuesRead {
  values: SettingsValues;
  /** The server's sources: without them «nothing changed» cannot be said. */
  source: ReadSource;
  /** Those, and the engines the file is judged against. */
  fileSource: ReadSource;
  /** Asks the server again: another window or device may have chosen since the page was opened. */
  refresh: () => Promise<unknown>;
  writers: Writers;
}

export function useSettingsValues(): SettingsValuesRead {
  const { preferences: { settings, themeMode, onThemeChange }, column } = useSettingsPageState();
  const { showArchived, onToggleArchived, viewMode, onViewModeChange } = column;
  const paneMemory = useNativePaneMemoryEvictionEnabled();
  const app = useSource<AppBehaviorSettings>('app', SOURCES.app);
  const notices = useSource<NoticesValues>('notices', SOURCES.notices);
  const cleanup = useSource<MediaRule>('cleanup', SOURCES.cleanup);
  const readable = useSource<ReadableSettings>('readable', SOURCES.readable);
  const { snapshot, error, retry } = useProvidersSnapshot();
  const catalog = useMemo<ModelCatalog | null>(() => (snapshot
    ? Object.fromEntries(snapshot.providers.map((p) => [p.name, { label: p.label ?? p.name, models: modelOptions(snapshot, p.name, null) }]))
    : null), [snapshot]);

  const values: SettingsValues = {
    local: settings, theme: themeMode, column: { viewMode, showArchived }, device: { paneMemory },
    app: app.value,
    notices: notices.value && NOTICE_TYPES.every((type) => notices.value!.types[type]) ? notices.value : null,
    cleanup: cleanup.value, readable: readable.value, catalog,
  };
  const source = joinSources([app.read, notices.read, cleanup.read, readable.read]);
  const fileSource = joinSources([source, { state: snapshot ? 'ok' : error ? 'failed' : 'reading', reread: retry }]);

  const writers: Writers = {
    notices: (changes) => noticesApi.chooseEach(changes),
    app: (patch) => appSettingsApi.update(patch),
    cleanup: async (rule) => { await putJson('/api/media-cleanup', rule); announceSaved('cleanup'); },
    readable: async (patch) => { await putJson('/api/readable-view/settings', patch); announceSaved('readable'); },
    local: (patch) => saveSettings({ ...loadSettings(), ...patch }),
    theme: onThemeChange,
    column: (patch) => {
      if (patch.viewMode !== undefined) onViewModeChange(patch.viewMode);
      if (patch.showArchived !== undefined && patch.showArchived !== showArchived) onToggleArchived();
    },
    device: (patch) => { if (patch.paneMemory !== undefined) setNativePaneMemoryEvictionEnabled(patch.paneMemory); },
  };

  const { reread: rereadApp } = app.read;
  const { reread: rereadNotices } = notices.read;
  const { reread: rereadCleanup } = cleanup.read;
  const { reread: rereadReadable } = readable.read;
  const refresh = useCallback(
    () => Promise.all([rereadApp(), rereadNotices(), rereadCleanup(), rereadReadable()]),
    [rereadApp, rereadNotices, rereadCleanup, rereadReadable],
  );

  return { values, source, fileSource, refresh, writers };
}
