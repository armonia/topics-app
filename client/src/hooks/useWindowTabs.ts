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

export function useWindowTabs(args: WindowTabsArgs) {
  const { isDetached, ready } = args;
  const tr = useT();
  const latest = useRefMirror({ ...args, tr });
  const [tabs, setTabs] = useState<WindowTabs | null>(null);
  const waiting = useRef<((now: WindowTabs) => void)[]>([]);

  useEffect(() => {
    if (!isTauri) return;
    let gone = false;
    let started: WindowTabs | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const names = isDetached ? EARLY.slice(0, 3) : EARLY;
    const wait = (e: Event) => {
      e.preventDefault();
      waiting.current.push(() => window.dispatchEvent(new CustomEvent(e.type, { detail: (e as CustomEvent).detail, cancelable: true })));
    };
    const stopWaiting = () => names.forEach((name) => window.removeEventListener(name, wait));
    names.forEach((name) => window.addEventListener(name, wait));
    const load = () => {
      import('../lib/windowTabsRuntime').then(({ startWindowTabs }) => {
        if (gone) return;
        stopWaiting();
        const now = started = startWindowTabs(latest, isDetached);
        setTabs(now);
        waiting.current.splice(0).forEach((go) => go(now));
      }, () => { if (!gone) retry = setTimeout(load, RETRY_MS); });
    };
    load();
    return () => {
      gone = true;
      clearTimeout(retry);
      stopWaiting();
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
