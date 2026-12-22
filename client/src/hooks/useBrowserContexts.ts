import { useState, useEffect, useCallback, useRef } from 'react';
import type { BrowserContextInfo } from '@/lib/buildSidebarItems';
import type { WSMessage } from '../types';
import { apiFetch } from '../lib/shell/net';
import { sameJsonValue } from '../lib/sameJsonValue';

const POLL_INTERVAL_FALLBACK = 30_000; // 30s fallback

export function useBrowserContexts(
  enabled: boolean,
  onMessage?: (handler: (msg: WSMessage) => void) => () => void
): {
  contexts: BrowserContextInfo[];
  closeContext: (id: string) => Promise<void>;
} {
  const [contexts, setContexts] = useState<BrowserContextInfo[]>([]);
  const lastUpdateRef = useRef<number>(0);

  const loadContexts = useCallback(async () => {
    try {
      const fetchTime = Date.now();
      const resp = await apiFetch('/api/browser/status');
      if (resp.ok) {
        if (lastUpdateRef.current > fetchTime) return;
        lastUpdateRef.current = fetchTime;
        const data = await resp.json();
        const next: BrowserContextInfo[] = data.details || [];
        // The poll mostly brings back the same list: a new array would rebuild the sidebar for nothing.
        setContexts((prev) => (sameJsonValue(prev, next) ? prev : next));
      }
    } catch {
      setContexts((prev) => (prev.length === 0 ? prev : []));
    }
  }, []);

  // Initial fetch
  useEffect(() => {
    if (!enabled) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loadContexts is async: setContexts only runs after the awaited /api/browser/status fetch resolves (a microtask, not synchronous), and is a one-shot fetch-on-enable, not derived render state.
    loadContexts();
  }, [enabled, loadContexts]);

  // WS subscription
  useEffect(() => {
    if (!enabled || !onMessage) return;
    return onMessage((msg: WSMessage) => {
      if (msg.type === 'browser:navigate') {
        lastUpdateRef.current = Date.now();
        loadContexts();
      }
    });
  }, [enabled, onMessage, loadContexts]);

  // Fallback polling
  useEffect(() => {
    if (!enabled) return;
    const interval = setInterval(loadContexts, POLL_INTERVAL_FALLBACK);
    return () => clearInterval(interval);
  }, [enabled, loadContexts]);

  const closeContext = useCallback(async (id: string) => {
    try {
      await apiFetch(`/api/browsers/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setContexts(prev => prev.filter(c => c.id !== id));
    } catch (err) {
      console.error('[BrowserContexts] Close failed:', err);
    }
  }, []);

  return { contexts, closeContext };
}
