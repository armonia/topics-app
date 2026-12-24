/**
 * The door to the tabs of other windows: `lib/windowTabsRuntime.ts`, loaded in
 * the desktop app only. What happens before it is there waits for it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isTauri } from '../lib/shell/index';
import { GO_TO_PANE_EVENT, SHOW_PANE_EVENT, TEAR_OFF_EVENT } from '../lib/windowTabs';
import type { WindowTabs, WindowTabsArgs } from '../lib/windowTabsRuntime';
import { spaceWindowsNow } from '../state/windowPresence';
import { useRefMirror } from './useRefMirror';
import { useT } from './useT';

const EARLY = [SHOW_PANE_EVENT, GO_TO_PANE_EVENT, 'topics:space-window-closed', TEAR_OFF_EVENT];
/** The chunk did not come: without it the tabs of a closed window stay away. */
const RETRY_MS = 2_000;

export function useWindowTabs(args: Omit<WindowTabsArgs, 'hadTabs'> & { shown: number }) {
  const { isDetached, ready, shown } = args;
  const tr = useT();
  // Seen from the first render: the last tab may leave before the chunk is here,
  // and its window would stay open, empty.
  const hadTabs = useRef(false);
  useEffect(() => { if (shown) hadTabs.current = true; }, [shown]);
  const latest = useRefMirror({ ...args, tr, hadTabs });
  const [tabs, setTabs] = useState<WindowTabs | null>(null);
  const waiting = useRef<((now: WindowTabs) => void)[]>([]);

  useEffect(() => {
    if (!isTauri) return;
    const early = new AbortController();
    let started: WindowTabs | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    for (const name of EARLY) {
      window.addEventListener(name, (e) => {
        e.preventDefault();
        waiting.current.push(() => window.dispatchEvent(e));
      }, { signal: early.signal });
    }
    const load = async () => {
      try {
        const { startWindowTabs } = await import('../lib/windowTabsRuntime');
        if (gone) return;
        early.abort();
        started = startWindowTabs(latest, isDetached);
      } catch {
        if (!gone) retry = setTimeout(load, RETRY_MS);
        return;
      }
      const now = started;
      setTabs(now);
      waiting.current.splice(0).forEach((go) => go(now));
    };
    void load();
    return () => {
      gone = true;
      early.abort();
      clearTimeout(retry);
      started?.stop();
    };
  }, [isDetached, latest]);

  useEffect(() => { if (ready) tabs?.restore(); }, [ready, tabs]);

  /** For a click: `true` when another window takes it, or `otherwise` runs later. */
  const goElsewhere = useCallback((id: string, otherwise: () => void): boolean => {
    if (tabs) return tabs.goElsewhere(id, otherwise);
    if (!isTauri || spaceWindowsNow().size === 0) return false;
    waiting.current.push((now) => { if (!now.goElsewhere(id, otherwise)) otherwise(); });
    return true;
  }, [tabs]);

  return { goElsewhere };
}
