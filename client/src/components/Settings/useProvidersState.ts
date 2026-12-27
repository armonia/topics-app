/**
 * THE PROVIDERS, THEIR SETTINGS AND WHAT CAN BE DONE WITH THEM: one state for
 * the levels of the model selector and for the Agents page of Settings, so the
 * two never say different things. The snapshot is pushed over the WS; the rest
 * is read once by whoever mounts.
 */
import '../../lib/i18n-settings-words';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProviderSnapshotEntry } from '../../types';
import { providersApi, appSettingsApi, type AppBehaviorSettings, type CliAgentPresence } from '../../lib/api';
import type { DirectEndpointView } from '../../../../shared/direct-endpoints';
import { providerNameForEndpoint } from '../../../../shared/direct-endpoints';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { useT } from '../../hooks/useT';
import { endpointHost, providerCards } from './providersModel';
import { PROVIDER_MODEL_FIELD } from './providerFormat';
import type { TestResult } from './ProviderDetail';

/** How long a test waits for a fresh snapshot before it reports a timeout. */
const TEST_WATCHDOG_MS = 15_000;

/** One settings copy shared by every level. Saves reconcile with the server;
 *  `apply` mirrors changes made through the separate provider-default endpoint. */
function useBehaviorSettings() {
  const [settings, setSettings] = useState<AppBehaviorSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tr = useT();

  useEffect(() => {
    let live = true;
    appSettingsApi.get()
      .then((s) => { if (live) setSettings(s); })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : tr('ai.providers.saveError')); });
    return () => { live = false; };
  }, [tr]);

  const apply = useCallback((patch: Partial<AppBehaviorSettings>) => {
    setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
  }, []);

  const save = useCallback(async (patch: Partial<AppBehaviorSettings>) => {
    setSaving(true);
    setError(null);
    apply(patch);
    try {
      setSettings(await appSettingsApi.update(patch));
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('ai.providers.saveError'));
      // Re-fetch to drop the optimistic value on failure.
      try { setSettings(await appSettingsApi.get()); } catch { /* keep the last one */ }
      throw e;
    } finally {
      setSaving(false);
    }
  }, [apply, tr]);

  return { settings, saving, error, save, apply };
}

/**
 * The test and the retry of a provider: ask the server for a fresh probe of one provider and
 * read the answer from the snapshot it pushes, so every window sees the same
 * state. A watchdog stops the spinner if no fresh entry arrives in time.
 */
function useProviderTest(entries: ProviderSnapshotEntry[], refresh: (name?: string) => Promise<void>) {
  const tr = useT();
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, TestResult>>({});
  const triggeredAt = useRef(new Map<string, string>());
  const watchdog = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (watchdog.current) clearTimeout(watchdog.current); }, []);

  useEffect(() => {
    if (!testing) return;
    const entry = entries.find((e) => e.name === testing);
    const previous = triggeredAt.current.get(testing);
    if (!entry || !previous || entry.fetchedAt === previous) return;
    const ok = entry.status === 'ready';
    const message = ok
      ? [tr('ai.selector.status.ready'), entry.models.length ? tr('ai.test.models', { count: entry.models.length }) : '', entry.version ? `v${entry.version}` : '']
        .filter(Boolean).join(' · ')
      : entry.lastError ?? tr(`ai.selector.status.${entry.status}`);
    if (watchdog.current) { clearTimeout(watchdog.current); watchdog.current = null; }
    setResults((prev) => ({ ...prev, [testing]: { ok, message, at: Date.now() } }));
    triggeredAt.current.delete(testing);
    setTesting(null);
  }, [entries, testing, tr]);

  const test = useCallback(async (name: string) => {
    triggeredAt.current.set(name, entries.find((e) => e.name === name)?.fetchedAt ?? '');
    setTesting(name);
    if (watchdog.current) clearTimeout(watchdog.current);
    watchdog.current = setTimeout(() => {
      watchdog.current = null;
      triggeredAt.current.delete(name);
      setResults((prev) => ({ ...prev, [name]: { ok: false, message: tr('ai.test.timedOut'), at: Date.now() } }));
      setTesting(null);
    }, TEST_WATCHDOG_MS);
    try {
      await refresh(name);
    } catch (err) {
      if (watchdog.current) { clearTimeout(watchdog.current); watchdog.current = null; }
      triggeredAt.current.delete(name);
      setResults((prev) => ({ ...prev, [name]: { ok: false, message: err instanceof Error ? err.message : tr('ai.test.failed'), at: Date.now() } }));
      setTesting(null);
    }
  }, [entries, refresh, tr]);

  return { testing, results, test };
}

/** The programs the server looks for, and the endpoints it keeps. */
function useLocalSources() {
  const [agents, setAgents] = useState<CliAgentPresence[]>([]);
  const [endpoints, setEndpoints] = useState<DirectEndpointView[]>([]);
  const loadEndpoints = useCallback(async () => {
    try {
      setEndpoints((await providersApi.listEndpoints()).endpoints);
    } catch {
      // A failed list is an empty list: the cards still come from the snapshot.
      setEndpoints([]);
    }
  }, []);
  useEffect(() => {
    let live = true;
    providersApi.cliAgents().then((res) => { if (live) setAgents(res.agents); }, () => { /* no programs to show */ });
    providersApi.listEndpoints().then((res) => { if (live) setEndpoints(res.endpoints); }, () => { /* the snapshot still lists them */ });
    return () => { live = false; };
  }, []);
  return { agents, setAgents, endpoints, loadEndpoints };
}

export function useProvidersState() {
  const tr = useT();
  const { snapshot, loading, error, refresh, retry } = useProvidersSnapshot();
  const entries = useMemo(() => snapshot?.providers ?? [], [snapshot]);
  const { settings, saving, error: settingsError, save, apply } = useBehaviorSettings();
  const { testing, results, test } = useProviderTest(entries, refresh);
  const { agents, setAgents, endpoints, loadEndpoints } = useLocalSources();
  const [defaultError, setDefaultError] = useState<string | null>(null);

  const names = useMemo(() => new Set(entries.map((entry) => entry.name)), [entries]);
  const hosts = useMemo(() => Object.fromEntries(endpoints.flatMap((endpoint) => {
    const host = endpointHost(endpoint.baseUrl);
    return host ? [[providerNameForEndpoint(endpoint), host]] : [];
  })), [endpoints]);
  const unregistered = useMemo(
    () => agents.filter((agent) => agent.installed && !names.has(agent.id)).map((agent) => ({ name: agent.id, label: agent.name })),
    [agents, names],
  );
  const cards = useMemo(() => providerCards(snapshot, unregistered, hosts), [snapshot, unregistered, hosts]);

  const setDefault = async (name: string) => {
    setDefaultError(null);
    try {
      await providersApi.setDefault(name);
      apply({ aiProvider: name });
      await refresh();
    } catch {
      setDefaultError(tr('ai.providers.default.error'));
    }
  };
  const clearDefault = async () => {
    setDefaultError(null);
    try {
      await save({ aiProvider: null });
      await refresh();
    } catch {
      setDefaultError(tr('ai.providers.default.error'));
    }
  };

  const modelSharedWith = (name: string) => {
    const field = PROVIDER_MODEL_FIELD[name];
    if (!field) return [];
    return entries.filter((e) => e.name !== name && PROVIDER_MODEL_FIELD[e.name] === field).map((e) => e.label ?? e.name);
  };

  return {
    snapshot, loading, error, refresh, retry, entries, settings, saving, settingsError, save, testing, results, test,
    agents, setAgents, endpoints, loadEndpoints, names, cards, defaultError, setDefault, clearDefault, modelSharedWith,
  };
}
