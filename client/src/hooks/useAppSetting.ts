import { useSyncExternalStore } from 'react';
import { loadSettings, SETTINGS_CHANGED_EVENT } from '../lib/settings';
import type { AppSettings } from '../types';

function subscribe(changed: () => void): () => void {
  window.addEventListener(SETTINGS_CHANGED_EVENT, changed);
  window.addEventListener('storage', changed);
  return () => {
    window.removeEventListener(SETTINGS_CHANGED_EVENT, changed);
    window.removeEventListener('storage', changed);
  };
}

/** One on-or-off preference, followed from a component `App` does not hand the settings to. */
export function useAppFlag(key: { [K in keyof AppSettings]-?: AppSettings[K] extends boolean ? K : never }[keyof AppSettings]): boolean {
  return useSyncExternalStore(subscribe, () => loadSettings()[key]);
}
