import { useCallback } from 'react';
import { LEVEL_COVERED_ATTR } from '../components/Shared/levelFrameContext';

/**
 * useMenuKeyboard — la tastiera di un menu, in un posto solo.
 *
 * Due comportamenti, entrambi sul PANNELLO (che deve avere il fuoco:
 * `tabIndex={-1}` + `focus()` all'apertura):
 *
 *   1. **Roving** — ↓/↑ scorrono le righe, Home/End vanno agli estremi. Era già
 *      dentro `Menu.tsx`; qui è estratto perché serve anche alla palette ⌘N,
 *      che non passa da `Menu` (è centrata, non ancorata) e quindi non aveva
 *      NESSUNA navigazione da tastiera.
 *   2. **Mnemonic** — un tasto NUDO attiva la riga che lo dichiara con
 *      `data-mnemonic`. È il pezzo che rende il menu «⌘N poi B = nuovo
 *      browser»: un accordo, non una modalità. Generico apposta — qualunque
 *      menu ci entra mettendo `data-mnemonic` sulle sue righe, senza toccare
 *      questo file.
 *
 * Il tasto nudo NON viene intercettato quando arriva da un campo di testo
 * dentro il menu (un filtro, un rename inline): lì una "b" è una lettera, non
 * un comando. Stesso motivo per cui si ignora ogni combinazione con
 * ⌘/Ctrl/Alt: quelle appartengono alle scorciatoie globali.
 */

/** Righe realmente focalizzabili. I `<button>` entrano senza dover dichiarare
 *  un role, così i menu esistenti diventano navigabili senza modifiche. */
const ITEM_SELECTOR =
  '[role="menuitem"]:not([aria-disabled="true"]), [role="option"]:not([aria-disabled="true"]), [role="spinbutton"], '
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

/** L'attributo che una riga usa per dichiarare la propria lettera. */
export const MNEMONIC_ATTR = 'data-mnemonic';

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

/**
 * Quale riga attivare per un tasto nudo, dato l'elenco delle mnemonic. Puro,
 * così la regola (case-insensitive, prima corrispondenza, nessuna = nessuna
 * azione) si testa senza DOM.
 */
export function mnemonicMatch(mnemonics: readonly (string | null)[], key: string): number {
  if (key.length !== 1) return -1;
  const want = key.toLowerCase();
  return mnemonics.findIndex((m) => !!m && m.toLowerCase() === want);
}

export interface UseMenuKeyboardOptions {
  panelRef: React.RefObject<HTMLElement | null>;
  /** false = il pannello gestisce da sé la tastiera (campo di ricerca + lista
   *  custom): nessun roving, nessuna mnemonic. */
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

      // Mnemonic: tasto nudo, fuori da un campo di testo.
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const rows = reachable(panel, `[${MNEMONIC_ATTR}]`);
      if (rows.length === 0) return;
      const hit = mnemonicMatch(rows.map((r) => r.getAttribute(MNEMONIC_ATTR)), e.key);
      if (hit < 0) return;
      e.preventDefault();
      rows[hit].click();
    },
    [panelRef, enabled],
  );
}
