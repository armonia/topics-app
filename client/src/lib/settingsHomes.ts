/**
 * WHERE EACH PREFERENCE LIVES, as data a test can read.
 *
 * A home is a surface that shows the current value AND changes it, both ways.
 * Commands that only push a value in from somewhere else (the pause card's
 * «keep always», a project's «mute» in its context menu) are not homes: they
 * act on one item where it stands, and the list they feed is read and undone
 * in its home.
 */
import type { AppSettings } from '../types';

export type SettingSurface =
  | 'settings-page/appearance'
  | 'settings-page/notifications'
  | 'settings-page/sidebar'
  | 'settings-page/system'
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
  nativeGitStatusEnabled: ['settings-page/system'],
  nativeFileTreeEnabled: ['settings-page/system'],
  showBoardRow: ['settings-page/sidebar'],
  tabsPosition: ['settings-page/sidebar'],
  closeArchives: ['settings-page/sidebar'],
  pinnedClosable: ['settings-page/sidebar'],
  footMemory: ['settings-page/sidebar'],
  footCpu: ['settings-page/sidebar'],
  footFps: ['settings-page/sidebar'],
  keepLiveSites: ['settings-page/system'],
  rustPtyBridgeEnabled: ['settings-page/system'],
  rustFrontEnabled: ['settings-page/system'],
  rustGateEnabled: ['settings-page/system'],
  sidebarWidth: ['sidebar-column'],
  sidebarCollapsed: ['sidebar-column'],
  sidebarWidthExpanded: ['sidebar-column'],
};
