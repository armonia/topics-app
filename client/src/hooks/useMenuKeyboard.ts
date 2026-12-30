import { useCallback } from 'react';
import { LEVEL_COVERED_ATTR } from '../components/Shared/levelFrameContext';

/**
 * The keyboard of a menu: arrows, Home and End walk its rows. A key typed into
 * a field of the menu (a filter, an inline rename) belongs to that field.
 */

/** Righe realmente focalizzabili. I `<button>` entrano senza dover dichiarare
 *  un role, così i menu esistenti diventano navigabili senza modifiche. */
const ITEM_SELECTOR =
  // An icon of a strip out of use (Back with no history) takes no focus, and one
  // past the first (`data-roving-skip`) is reached by left and right.
  '[role="menuitem"]:not([aria-disabled="true"]):not([disabled]):not([data-roving-skip]), [role="option"]:not([aria-disabled="true"]), [role="spinbutton"], '
  // A radio group is one stop (its checked radio), and a control's own
  // helper buttons (`data-roving-skip`, the stepper's minus and plus) are
  // reached through the control, never by the arrows of the menu.
  + 'button:not([disabled]):not([data-roving-skip]):not([role="radio"][aria-checked="false"])';

/** The rows of `panel` in sight: not those a level drawn inside it has covered. */
function reachable(panel: HTMLElement, selector: string): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(selector)).filter((el) => {
    const covered = el.closest(`[${LEVEL_COVERED_ATTR}]`);
    return !covered || !panel.contains(covered);
  });
}

/** The first row the arrows would reach in `panel`, or null when it has none. */
export function firstMenuItem(panel: HTMLElement): HTMLElement | null {
  return reachable(panel, ITEM_SELECTOR)[0] ?? null;
}

/** The field a panel wants the focus on when it opens: the search of a list,
 *  under an element marked `data-level-focus`. */
export function openingField(panel: HTMLElement): HTMLElement | null {
  return panel.querySelector<HTMLElement>('[data-level-focus] input');
}

/**
 * A field that owns its own keys. Exported because a menu that hosts a form (a
 * level of the user menu with an API key field) must not steal them either:
 * the arrows, Home and End move the caret there, never the menu's focus.
 */
export function isTypingSurface(el: EventTarget | null): boolean {
  const n = el as HTMLElement | null;
  if (!n || !n.tagName) return false;
  const tag = n.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || n.isContentEditable === true;
}

export interface UseMenuKeyboardOptions {
  panelRef: React.RefObject<HTMLElement | null>;
  /** false = il pannello gestisce da sé la tastiera (campo di ricerca + lista
   *  custom): nessun roving. */
  enabled?: boolean;
}

export function useMenuKeyboard({ panelRef, enabled = true }: UseMenuKeyboardOptions) {
  return useCallback(
    (e: React.KeyboardEvent) => {
      if (!enabled) return;
      const panel = panelRef.current;
      if (!panel) return;
      // A key typed into a field of the menu belongs to the field: the arrows,
      // Home and End move its caret, a letter is a letter (a form level of the
      // user menu holds API keys, URLs and codes).
      if (isTypingSurface(e.target)) return;

      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        const items = reachable(panel, ITEM_SELECTOR);
        if (items.length === 0) return;
        e.preventDefault();
        // A radio in focus without being the checked one is not a stop: its
        // group is, and the arrows go on from there.
        const active = document.activeElement as HTMLElement;
        const group = active?.getAttribute('role') === 'radio' ? active.closest('[role="radiogroup"]') : null;
        const idx = items.findIndex((el) => el === active || !!group?.contains(el));
        const target =
          e.key === 'Home' ? 0
          : e.key === 'End' ? items.length - 1
          : e.key === 'ArrowDown' ? (idx < 0 ? 0 : (idx + 1) % items.length)
          : idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
        items[target]?.focus();
        return;
      }
    },
    [panelRef, enabled],
  );
}
