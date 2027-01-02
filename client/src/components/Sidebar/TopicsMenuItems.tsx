/**
 * THE COMMANDS OF THE COLUMN, written once and mounted twice.
 *
 * These rows used to live inline in `App.tsx`, inside the dropdown that opened
 * from the word «Topics» at the top of the sidebar. That title is not a menu
 * any more on the desktop: the whole submenu moved UNDER THE USER CARD at the
 * foot of the column, which is now the single door of the chrome (profile,
 * people, groups, machine, and these). The phone keeps its header menu, because
 * down there the column is a drawer and there is no identity band in it.
 *
 * Two surfaces, so the rows are a component and not a copy: the spec's own
 * words about the status rows apply verbatim here (SIDEBAR-STATUS-01, «the SAME
 * implementation on desktop and on phone: two copies of one answer are two
 * copies that one day answer differently»).
 *
 * ── ONLY WHAT IS DAILY ───────────────────────────────────────────────────────
 * What is chosen once is on the Settings page, behind ONE row. The terminals
 * running right now stay, because they are looked at many times a day. The two
 * panel commands are in the field («reset panels», «arrange»), and the tab bar
 * offers them too.
 *
 * History is not here: the empty field resumes from it, and the word
 * «history» in the field opens all of it (NEWTAB-ARC-03).
 *
 * THE FORMS ARE NOT HERE. AI providers, tools and calendar live where they are
 * used (the model selector, the composer's «+», the calendar tile) and the
 * palette opens each by its name (SETHOME-01).
 *
 * WHAT IS NOT HERE: performance, version and restart. They are `SidebarSystemMenu`,
 * which was already one component for both screens, and they sit BELOW these
 * rows in either host: above the things that DO something, below the things
 * that SAY something.
 */
import { SettingsRows } from './SettingsRows';
import { LiveTerminalsLevel } from '../Shared/LiveTerminalsLevel';
import type { MenuPreferences } from './menuPreferences';

export interface TopicsMenuItemsProps {
  /** The finger or the mouse: passed in, never measured here, so the trigger
   *  and its rows cannot end up sized for two different hands. */
  isMobile: boolean;
  /** Read for the live terminals row alone: every preference is on the Settings page. */
  preferences: MenuPreferences;
  /** Closes whichever menu is hosting these rows. */
  onClose: () => void;
}

export function TopicsMenuItems({
  isMobile,
  preferences,
  onClose,
}: TopicsMenuItemsProps) {
  return (
    <>
      <SettingsRows isMobile={isMobile} onClose={onClose} />

      {/* EVERY TERMINAL RUNNING ON THE MAC, outside Topics too. */}
      {preferences.settings.showLiveTerminals !== false && <LiveTerminalsLevel onClose={onClose} />}
    </>
  );
}
