import { useMemo } from 'react';
import type { SettingsPageState } from '../components/SettingsPage/settingsPageContext';
import type { MenuPreferences } from '../components/Sidebar/AppearanceLevel';
import type { useSidebarState } from './useSidebarState';

/** What `App` hands to the Settings tab: the same preferences and the same column the user menu changes. */
export function useSettingsPageHost(
  preferences: MenuPreferences,
  { showArchived, toggleShowArchived, viewMode, setViewMode }: Pick<ReturnType<typeof useSidebarState>, 'showArchived' | 'toggleShowArchived' | 'viewMode' | 'setViewMode'>,
): SettingsPageState {
  return useMemo(() => ({
    preferences,
    column: { showArchived, onToggleArchived: toggleShowArchived, viewMode, onViewModeChange: setViewMode },
  }), [preferences, showArchived, toggleShowArchived, viewMode, setViewMode]);
}
