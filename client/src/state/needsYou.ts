/**
 * THE NEEDS-YOU LIST IN THE WINDOW: `GET /api/needs-you` and the `dockCount`
 * setting, read on mount, every 30 seconds and shortly after the attention
 * store moves. The list is what the bell's «Decide» group shows and, with
 * `dockCount` at `needs-you`, what the Dock, tray and PWA badge count.
 */
import { useEffect, useState } from 'react';
import type { NeedsYouRow } from '../../../shared/needs-you';
import { appSettingsApi, fetchNeedsYou } from '../lib/apiSystem';
import { dockCountMode } from '../lib/dockCount';
import { sameJsonValue } from '../lib/sameJsonValue';
import type { DockCountMode } from '../../../shared/needs-you';
import { useAttentionStore } from './attention';

export interface NeedsYouState {
  mode: DockCountMode;
  /** null until the first read. */
  rows: NeedsYouRow[] | null;
}

const REFRESH_MS = 30_000;
const SETTLE_MS = 1_500;

export function useNeedsYou(): NeedsYouState {
  const [state, setState] = useState<NeedsYouState>({ mode: 'lit', rows: null });
  useEffect(() => {
    let cancelled = false;
    let settle: ReturnType<typeof setTimeout> | null = null;
    const read = async () => {
      try {
        const settings = await appSettingsApi.get();
        const mode = dockCountMode(settings.dockCount);
        // The list is only worth reading when something shows it.
        const rows = mode === 'needs-you' ? await fetchNeedsYou() : null;
        // The same answer keeps its identity: the bell's ledger is recomputed from it.
        if (!cancelled) setState((prev) => (sameJsonValue(prev, { mode, rows }) ? prev : { mode, rows }));
      } catch { /* the ledger total keeps standing */ }
    };
    void read();
    const timer = setInterval(() => void read(), REFRESH_MS);
    const unsubscribe = useAttentionStore.subscribe(() => {
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => void read(), SETTLE_MS);
    });
    return () => { cancelled = true; clearInterval(timer); unsubscribe(); if (settle) clearTimeout(settle); };
  }, []);
  return state;
}
