import type { AppSettings, ThemeMode } from '../../types';

/** What the preference controls read and write, as `App` hands it down. */
export interface MenuPreferences {
  settings: AppSettings;
  onSettingChange: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  themeMode: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  /** Opens the keyboard shortcuts window (⌘/). */
  onOpenShortcuts: () => void;
}
