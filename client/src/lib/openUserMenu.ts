/**
 * OPEN THE USER MENU, or the page of one of the things it used to hold, from
 * anywhere.
 *
 * The menu is six rows and no level (USERMENU-01), so a request that names one
 * is a request for its page in the Settings: the doors that ask by name (the
 * bell, the palette, the plan-limit notice, the `/lavori` link) keep asking
 * here and never learn where a page lives.
 *
 * Without a name the menu itself opens. It is owned by two hosts (the user card
 * on the desktop, the title menu on the phone) that no caller can reach through
 * props, so the request is an event, in the same shape as `topics:open-utility`.
 */
import { openSettingsPlace } from '../components/SettingsPage/settingsNav';
import { type SettingsSection } from '../components/SettingsPage/settingsIndex';

/** The event both hosts listen to. */
export const OPEN_USER_MENU_EVENT = 'topics:open-user-menu';

export type UserMenuLevel =
  | 'plan' | 'devices' | 'nodes' | 'performance' | 'agents' | 'tools' | 'context'
  | 'appearance' | 'notifications' | 'view';

/** Where each one lives, down to the setting when it is not the whole page. */
const PLACE: Record<UserMenuLevel, [SettingsSection, string?]> = {
  plan: ['people', 'plan'],
  devices: ['devices'],
  nodes: ['devices', 'machines'],
  performance: ['system', 'performance'],
  agents: ['system', 'agentsJobs'],
  tools: ['system', 'agentTools'],
  context: ['system', 'agentTools'],
  appearance: ['appearance'],
  notifications: ['notifications'],
  view: ['sidebar'],
};

/** Opens the page of `level`, or the user menu with the focus on its first row. */
export function openUserMenu(level?: UserMenuLevel): void {
  if (level) openSettingsPlace(...PLACE[level]);
  else window.dispatchEvent(new CustomEvent(OPEN_USER_MENU_EVENT));
}
