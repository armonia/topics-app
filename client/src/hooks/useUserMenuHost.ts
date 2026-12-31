/**
 * Out of App's body: the preferences the Settings page reads and writes
 * (`useMenuPreferences`), and the request to open the user menu that its two
 * hosts answer (`useUserMenuRequest`): the title menu on the phone, the user
 * card on the desktop (`Sidebar/IdentityBlock`).
 */
import { useCallback, useEffect, useMemo, type Dispatch, type SetStateAction } from 'react';
import type { AppSettings, ThemeMode } from '../types';
import { saveSettings } from '../lib/settings';
import { OPEN_USER_MENU_EVENT } from '../lib/openUserMenu';
import type { MenuPreferences } from '../components/Sidebar/menuPreferences';

export function useMenuPreferences({ settings, setSettings, themeMode, setTheme, onOpenShortcuts }: {
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  themeMode: ThemeMode;
  setTheme: (mode: ThemeMode) => void;
  onOpenShortcuts: () => void;
}): MenuPreferences {
  const onSettingChange = useCallback(<K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    const next = { ...settings, [key]: value };
    setSettings(next);
    saveSettings(next);
  }, [settings, setSettings]);
  return useMemo(() => ({
    settings,
    onSettingChange,
    themeMode,
    onThemeChange: setTheme,
    onOpenShortcuts,
  }), [settings, onSettingChange, themeMode, setTheme, onOpenShortcuts]);
}

/** Calls `open` when a door asks for the menu (`openUserMenu`). `open` must be stable. */
export function useUserMenuRequest(enabled: boolean, open: () => void): void {
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener(OPEN_USER_MENU_EVENT, open);
    return () => window.removeEventListener(OPEN_USER_MENU_EVENT, open);
  }, [enabled, open]);
}
