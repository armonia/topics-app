/**
 * WHERE EACH PREFERENCE LIVES, as data a test can read.
 *
 * A home is a surface that shows the current value AND changes it, both ways.
 * Commands that only push a value in from somewhere else (the pause card's
 * «keep always», a project's «mute» in its context menu) are not homes: they
 * act on one item where it stands, and the list they feed is read and undone
 * in its home.
 *
 * The levels of the user menu that show the same preferences are the quick way to
 * them until the menu gives them up: they write through the same setters, so they
 * cannot disagree with the page, and the page is the home.
 */
import type { AppSettings } from '../types';

export type SettingSurface =
  | 'settings-page/appearance'
  | 'settings-page/notifications'
  | 'settings-page/sidebar'
  | 'user-menu/system/performance'
  | 'sidebar-column';

export const SETTINGS_HOMES: Record<keyof AppSettings, readonly SettingSurface[]> = {
  fontSize: ['settings-page/appearance'],
  messageDensity: ['settings-page/appearance'],
  chatMaxWidth: ['settings-page/appearance'],
  floatingSplits: ['settings-page/appearance'],
  language: ['settings-page/appearance'],
  notificationsEnabled: ['settings-page/notifications'],
  notificationsSound: ['settings-page/notifications'],
  notifyEvenWhenFocused: ['settings-page/notifications'],
  mutedProjects: ['settings-page/notifications'],
  nativeGitStatusEnabled: ['user-menu/system/performance'],
  nativeFileTreeEnabled: ['user-menu/system/performance'],
  showBoardRow: ['settings-page/sidebar'],
  showLiveTerminals: ['settings-page/sidebar'],
  tabsPosition: ['settings-page/sidebar'],
  closeArchives: ['settings-page/sidebar'],
  pinnedClosable: ['settings-page/sidebar'],
  keepLiveSites: ['user-menu/system/performance'],
  rustPtyBridgeEnabled: ['user-menu/system/performance'],
  rustFrontEnabled: ['user-menu/system/performance'],
  rustGateEnabled: ['user-menu/system/performance'],
  sidebarWidth: ['sidebar-column'],
  sidebarCollapsed: ['sidebar-column'],
  sidebarWidthExpanded: ['sidebar-column'],
};
