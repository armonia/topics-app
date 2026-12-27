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
 * ── WHY THEY ARE GROUPED NOW ────────────────────────────────────────────────
 * What is chosen once (appearance, notifications, the column, the agents) is a
 * page of the Settings, one row each. What stays here is what is done many
 * times a day: arranging the panels and the terminals running right now.
 *
 * History is not here: the empty field resumes from it, and the word
 * «history» in the field opens all of it (NEWTAB-ARC-03).
 *
 * THE FORMS ARE NOT HERE. AI providers, tools and calendar live where they are
 * used (the model selector, the composer's «+», the calendar tile) and the
 * palette opens each by its name (SETHOME-01): this menu keeps who you are and
 * how the app looks.
 *
 * WHAT IS NOT HERE: performance, version and restart. They are `SidebarSystemMenu`,
 * which was already one component for both screens, and they sit BELOW these
 * rows in either host: above the things that DO something, below the things
 * that SAY something.
 */
import { SettingsRows } from './SettingsRows';
import { Grid2x2, LayoutTemplate, RotateCcw } from 'lucide-react';
import { SubmenuItem } from '../Shared/SubmenuItem';
import { LiveTerminalsLevel } from '../Shared/LiveTerminalsLevel';
import { menuRowClass } from './menuRow';
import type { MenuPreferences } from './menuPreferences';
import { useT } from '@/hooks/useT';

export interface TopicsMenuItemsProps {
  /** The finger or the mouse: passed in, never measured here, so the trigger
   *  and its rows cannot end up sized for two different hands. */
  isMobile: boolean;
  /** Read for the live terminals row alone: every preference is on the Settings page. */
  preferences: MenuPreferences;
  /** The two panel commands exist only where panels do (`useSplitLayoutAvailable`):
   *  under 768px they would not fail, they would do nothing. */
  splitLayoutAvailable: boolean;
  /** Closes whichever menu is hosting these rows. */
  onClose: () => void;
}

export function TopicsMenuItems({
  isMobile,
  preferences,
  splitLayoutAvailable,
  onClose,
}: TopicsMenuItemsProps) {
  const tr = useT();
  const row = menuRowClass(isMobile);
  const glyph = isMobile ? 18 : 14;
  return (
    <>
      <SettingsRows isMobile={isMobile} onClose={onClose} />

      {/* HOW THE WINDOW IS ARRANGED. Two commands that are each other's
          inverse, which is exactly the pair that reads badly flat: side by
          side in one level you see they are a choice, not two buttons. */}
      {splitLayoutAvailable && (
        <button
          type="button"
          onClick={() => {
            window.dispatchEvent(new CustomEvent('topics:auto-tile-layout'));
            onClose();
          }}
          data-testid="topics-menu-arrange-now"
          className={row}
          title={tr('app.tileAll')}
        >
          <Grid2x2 size={glyph} className="flex-shrink-0" />
          <span className="flex-1 text-left">{tr('app.arrangePanels')}</span>
        </button>
      )}
      {splitLayoutAvailable && (
        <SubmenuItem
          icon={LayoutTemplate}
          label={tr('app.panelsGroup')}
          testId="topics-menu-panels"
        >
          {/* The same per-window action the palette and the tab-bar context
              menu expose (the shared `topics:reset-split-layout` bus): every
              split collapses into the single standalone cell, where panes live
              as tabs. Nothing is closed and it is undoable. */}
          <button
            type="button"
            onClick={() => {
              window.dispatchEvent(new CustomEvent('topics:reset-split-layout'));
              onClose();
            }}
            data-testid="topics-menu-reset-panels"
            className={row}
            title={tr('app.mergePanels')}
          >
            <RotateCcw size={glyph} className="flex-shrink-0" />
            <span className="flex-1 text-left">{tr('app.resetPanels')}</span>
          </button>
          {/* The inverse: auto-tile every open standalone pane into its own
              cell in a balanced grid. Also undoable. */}
          <button
            type="button"
            onClick={() => {
              window.dispatchEvent(new CustomEvent('topics:auto-tile-layout'));
              onClose();
            }}
            data-testid="topics-menu-auto-tile"
            className={row}
            title={tr('app.tileAll')}
          >
            <Grid2x2 size={glyph} className="flex-shrink-0" />
            <span className="flex-1 text-left">{tr('app.autoArrange')}</span>
          </button>
        </SubmenuItem>
      )}

      {/* EVERY TERMINAL RUNNING ON THE MAC, outside Topics too. */}
      {preferences.settings.showLiveTerminals !== false && <LiveTerminalsLevel onClose={onClose} />}
    </>
  );
}
