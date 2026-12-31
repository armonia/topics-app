/**
 * OPEN THE USER MENU, optionally on one of its levels, from anywhere.
 *
 * The user menu holds who you are and what you use every day: the account and
 * its plan, the people, the devices with the machines. Appearance,
 * notifications, the column, the agents' jobs and Performance are pages of the
 * Settings, and a request for one of them opens the page. The other forms live
 * where they are used (`lib/openHome`). Doors that land here: the bell's gear
 * on Notifications, and the palette's commands for the plan, the machines,
 * the look and the notifications. The menu is owned by two hosts (the user card on the desktop,
 * the title menu on the phone) that no caller can reach through props, so the
 * request is an event, in the same shape as `topics:open-utility`.
 */

/** The event both hosts listen to. */
export const OPEN_USER_MENU_EVENT = 'topics:open-user-menu';

/** The levels a request can land on. */
import { openSystemPlace } from '../components/System/systemNav';
import { openSettingsPlace, type SettingsSection } from '../components/SettingsPage/settingsNav';

/** The requests that are a page of the Settings, not a level of the menu (SETPAGE-08). */
const SETTINGS_PAGE: Partial<Record<UserMenuLevel, [SettingsSection, string?]>> = {
  plan: ['agents', 'plan'], appearance: ['appearance'], notifications: ['notifications'], view: ['sidebar'],
  performance: ['system', 'performance'], agents: ['system', 'agentsJobs'],
};

export type UserMenuLevel =
  | 'plan'
  | 'devices'
  /** The agents' tools page (MCP, skills, CLIs). */
  | 'tools'
  /** Devices, with its Machines section open. */
  | 'nodes'
  | 'appearance'
  | 'notifications'
  | 'view'
  /** Performance, on the System page of the Settings. */
  | 'performance'
  /** Agents and jobs, on the System page of the Settings (the palette, HUBBR-19). */
  | 'agents'
  /** System > the agents' context level (the palette, HUBBR-19). */
  | 'context';

export interface OpenUserMenuDetail {
  level?: UserMenuLevel;
}

/** Open the user menu, with `level` already open when given. Without a level
 *  the focus lands on the menu's first row. */
export function openUserMenu(level?: UserMenuLevel): void {
  // The agents' tools and context are sections of the System page, not menu levels.
  if (level === 'tools' || level === 'context') {
    openSystemPlace(level === 'tools' ? 'tools' : 'harness');
    return;
  }
  const page = level && SETTINGS_PAGE[level];
  if (page) {
    openSettingsPlace(...page);
    return;
  }
  window.dispatchEvent(new CustomEvent<OpenUserMenuDetail>(OPEN_USER_MENU_EVENT, { detail: { level } }));
}

/**
 * A level request as a value that changes on every request, so a host can
 * remount its menu (and with it the `defaultOpen` level) even when the same
 * level is asked for twice in a row.
 */
export interface UserMenuRequest {
  level: UserMenuLevel | null;
  n: number;
  /** Asked for without a level: focus the first row. */
  focusFirst?: boolean;
  /**
   * Bumped by a request that arrives while the menu is ALREADY open. `n` then
   * stays put: remounting would throw away a half-typed form in an open level.
   * The host moves the focus instead (the first row, or the level asked for).
   */
  focusN?: number;
}
