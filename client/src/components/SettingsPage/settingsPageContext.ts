/**
 * What the Settings page reads and writes besides the server's own settings: the
 * look of the app and the state of the column, as `App` holds them. A context,
 * because the page is a tab deep in the grid and the grid has no use for these.
 */
import { createContext, useContext } from 'react';
import type { SidebarViewMode } from '../../hooks/useSidebarState';
import type { MenuPreferences } from '../Sidebar/AppearanceLevel';

export interface SettingsPageState {
  preferences: MenuPreferences;
  column: {
    showArchived: boolean;
    onToggleArchived: () => void;
    viewMode: SidebarViewMode;
    onViewModeChange: (mode: SidebarViewMode) => void;
  };
}

export const SettingsPageContext = createContext<SettingsPageState | null>(null);

export function useSettingsPageState(): SettingsPageState {
  const state = useContext(SettingsPageContext);
  if (!state) throw new Error('The Settings page is drawn outside its provider');
  return state;
}
