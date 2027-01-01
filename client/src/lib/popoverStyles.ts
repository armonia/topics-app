import { STATUS_INK } from './statusVisual';

/**
 * popoverStyles — ONE canonical look for every floating MENU / DROPDOWN /
 * POPOVER / CONTEXT-MENU surface in the app. The sibling of:
 *   - lib/modalStyles.ts     → centered dialogs / modal windows
 *   - lib/selectionStyles.ts → the "selected" surface
 *
 * Before this module each menu hand-rolled its own radius (rounded-md vs
 * rounded-lg vs rounded-xl), shadow (shadow-lg vs shadow-xl) and border token
 * (border-app-border vs -light vs -input), so the browser menus, the chat
 * menus and the context menus all read as visibly different surfaces. The
 * worst offenders were the browser dropdowns (rounded-md + shadow-xl) — which
 * is exactly the divergence this module removes. Importing from here keeps
 * every popover in lockstep, the same precedent modalStyles set for dialogs.
 *
 * The canonical popover is a frosted `glass-surface` card: it floats over
 * OPAQUE content panes (unlike the window chrome, whose blur comes from native
 * vibrancy) so it carries its OWN backdrop-blur via `.glass-surface`. Hairline
 * `border-app-border`, soft 8px radius (`rounded-lg`), and `shadow-lg` for a
 * gentle lift that doesn't read as a heavy modal.
 */

/**
 * Stacking scale for floating surfaces. Tokenised so no call-site writes a
 * literal `z-[9999]` for a popover again, and so the ordering is stated in ONE
 * place: context-menus and dropdowns share a plane (they never coexist over the
 * same spot), and modals/palettes sit above them. The mobile bottom-sheet scrim
 * sits just under its sheet.
 *
 * Values are deliberately high (9998–10000) to clear the app's ad-hoc `z-[100]`
 * chrome; a popover must float over everything except a modal.
 *
 * «Except a modal» era FALSO fino al 2026-08-06, ed è per questo che ⌘N
 * sembrava aprire tutti i dropdown insieme: le palette a schermo intero
 * (⌘N, ⌘K, il pannello scorciatoie) scrivevano `z-[60]` a mano, cioè
 * DUEMILA volte sotto un popover a 9999. Entrambi figli di `document.body`,
 * stesso stacking context: il dropdown già aperto si disegnava nitido sopra
 * la palette E sopra il suo velo scuro. `Z_MODAL` chiude il buco — nessuna
 * superficie modale deve più scriversi uno z-index a mano.
 */
/**
 * Viewport inset every floating surface must stay within. It is the default of
 * `computeMenuPosition` (lib/popoverPosition.ts); exported here so the popovers
 * that position themselves by hand clamp to the SAME edge instead of each
 * inventing a number (or, as several did, not clamping at all and running off
 * the screen).
 */
export const POPOVER_MARGIN = 8;

/**
 * HOW WIDE A MENU IS: one scale, by ROLE, never by content.
 *
 * Every menu used to declare a floor (27 different numbers) and grow to its
 * longest row, so the same menu changed width while it was used: the chat menu
 * measured 200, 218, 302 and 687 px as its steps replaced each other, and a list
 * jumped when its data arrived. The width is now fixed before the content is
 * known: a long name truncates, a sentence wraps. `Menu` and
 * `ContextMenuPortal` apply it; a level inherits the role of the panel it opens
 * from (`LevelFrame`). `menuWidth.test.ts` refuses a number at a call site.
 */
export const MENU_WIDTH = {
  /** Commands, and every level of a menu of commands. */
  menu: 240,
  /** The menu of a row of the sidebar, and its levels: chat, project, folder, page, terminal. One width, whatever the row. */
  row: 320,
  /** A list to search or read, or a short form. */
  list: 320,
  /** A form with buttons beside its fields, a panel of data. */
  panel: 420,
  /** A dropdown that stays inside the sidebar: its narrowest (248) less the
   *  window margin on both sides, hung from the right edge of its trigger. */
  column: 232,
  // The declared exceptions: surfaces that are not menus and only hang like one.
  /** The board's grouped table, drawn in columns. */
  table: 650,
  /** The providers sheet, a centred dialog on the desktop. */
  sheet: 704,
  /** The task's file viewer: a diff needs its columns. */
  viewer: 736,
} as const;

/** A role of the scale; the trigger's own width and its longest choice (`Select`, as a
 *  native one does); the width of the field a list is typed into; or of the
 *  card a panel describes (`SessionPeek`: as wide as it, column or phone); or of
 *  the sidebar row a menu stands on: as wide as the column, never under a list. */
export type MenuWidth = keyof typeof MENU_WIDTH | { anchor: number; longest: number } | { field: number } | { card: number } | { sidebar: number };

/** A level as narrow as a list: the gloss of a preference goes under its line, and its select takes the room left. */
export const isListWide = (width: MenuWidth): boolean => width === 'list' || width === 'row';

/** How far a list may follow its trigger. */
const ANCHOR_WIDTH = { min: 160, max: 320 } as const;

/** What a row of a `Select` has around its words: borders 2, padding 24, tick 13, gap 8, scrollbar 4. */
const CHOICE_ROOM = 51;
/** The same less what the trigger has around them (37): a list this much wider holds every line the trigger holds. */
const TICK_ROOM = 14;

/** The width in px, before the window's ceiling. */
export function menuWidthPx(width: MenuWidth): number {
  if (typeof width === 'string') return MENU_WIDTH[width];
  if ('field' in width) return Math.round(width.field);
  if ('card' in width) return Math.round(width.card);
  if ('sidebar' in width) return Math.max(MENU_WIDTH.list, Math.round(width.sidebar));
  const wide = width.anchor + TICK_ROOM;
  const followed = Math.min(ANCHOR_WIDTH.max, Math.max(ANCHOR_WIDTH.min, wide));
  // A choice that stays on one line in the trigger stays on one line in the list.
  return Math.ceil(Math.max(followed, Math.min(width.longest + CHOICE_ROOM, Math.max(MENU_WIDTH.panel, wide))));
}

/** The CSS width: never wider than the window minus its margins. */
export function menuWidthCss(width: MenuWidth): string {
  return `min(${menuWidthPx(width)}px, calc(100vw - ${2 * POPOVER_MARGIN}px))`;
}

/**
 * HOW WIDE A DIALOG IS: three roles, the first one being the menus' own panel.
 * Nine dialogs used to write seven numbers.
 */
const DIALOG_WIDTH = {
  /** A question, or a short form: as wide as a menu's panel. */
  ask: MENU_WIDTH.panel,
  /** A form with several sections. */
  form: 560,
  /** Something to read in columns. */
  reader: 880,
} as const;

export type DialogWidth = keyof typeof DIALOG_WIDTH;

/** How tall a dialog's card may grow, and the fixed height of one that lays its own columns out. */
export const DIALOG_MAX_H = 'calc(var(--visible-h) * 0.86)';
export const DIALOG_COLUMNS_H = `min(640px, ${DIALOG_MAX_H})`;

/** Never wider than the window minus the layer's 16 px on each side. */
export function dialogWidthCss(width: DialogWidth): string {
  return `min(${DIALOG_WIDTH[width]}px, calc(100vw - 32px))`;
}

export const Z_POPOVER = 9999;
export const Z_CONTEXT_MENU = 9999; // same plane as popovers, by design
export const Z_POPOVER_SCRIM = 9998; // mobile bottom-sheet backdrop, just under the sheet
/**
 * Palette e dialoghi a schermo intero: SOPRA ogni popover, per definizione.
 *
 * È QUI che il piano dei modali è dichiarato, e da qui lo prende `MODAL_LAYER`
 * (`lib/modalStyles.ts`) — che è la forma con cui i modali lo usano davvero,
 * una classe Tailwind. Il legame è nel tipo di `MODAL_LAYER`, così cambiare
 * questo numero non compila finché non è cambiato anche là: prima erano due
 * letterali indipendenti tenuti insieme da un commento, ed è esattamente il
 * modo in cui `z-[60]` era finito 9939 sotto un dropdown.
 */
export const Z_MODAL = 10000;
/** Toasts and hints: over the dialog too, because the dialog is what they talk about (a save that failed). */
export const Z_NOTICE = Z_MODAL + 1;

/**
 * The floating panel itself, for menus whose container ALSO provides its own
 * `py-1` vertical rhythm around a list of items (dropdowns, context menus).
 * Add positioning (absolute/fixed + coords), `menuWidthCss` and `z-*` per call site.
 */
export const POPOVER_SURFACE =
  'glass-surface popover-more border border-app-border rounded-lg shadow-lg py-1 popover-enter';

/**
 * Same surface WITHOUT the `py-1` list padding, for panels that manage their
 * own internal layout (a header + scroll body, custom grids, search fields):
 * the console panel, the model picker, the slash-command menu, etc.
 */
export const POPOVER_PANEL =
  'glass-surface popover-more border border-app-border rounded-lg shadow-lg popover-enter';

/**
 * Una riga di menu: icona + etichetta. **45px dove c'è un dito**, 30px dove c'è
 * un puntatore.
 *
 * IL CANCELLO È IL DITO, NON LA LARGHEZZA. Era `md:`, cioè un test sui 768px
 * usato come sostituto della domanda vera, e le due cose non coincidono.
 * Misurato con queste classi sul CSS costruito:
 *
 *     390×844  (iPhone verticale)   → 45px   ✓
 *     844×390  (iPhone ORIZZONTALE) → 30px   ✗  stesso dito, riga da mouse
 *     820×1180 (iPad verticale)     → 30px   ✗  e qui `isMobile` è già true,
 *                                              cioè il foglio dal basso si apre
 *                                              col layout da telefono e le righe
 *                                              da mouse
 *     1440×900 (portatile)          → 30px   ✓
 *
 * Ora il gate è `coarse:` (`any-pointer: coarse`, dichiarata in index.css), che
 * è la stessa domanda che `useMobile.ts` fa con `isTouch` — e la sua regola,
 * scritta lì, è «affordance touch → isTouch». Il default torna a essere la riga
 * compatta e il dito è la variante: è il verso giusto, perché una riga da mouse
 * su un telefono è un errore, mentre una riga da dito su un desktop è solo
 * spazio sprecato.
 *
 * NB — un menu con TANTE voci non si rimette in riga togliendogli i 45px: gli si
 * dà un tetto e lo scroll (`max-height` + `overflow-y-auto`), come fa il menu
 * della tab in `PaneTabBar` e come ora fa il foglio dal basso in `Menu.tsx`.
 * Rimpicciolire le righe sposta il problema di qualche voce e rompe il bersaglio
 * per tutti gli altri menu.
 */
export const POPOVER_ITEM =
  'w-full flex items-center gap-2 px-3 py-1.5 coarse:py-3 text-left text-compact coarse:text-body-lg text-app-text hover:bg-app-hover transition-colors';


/**
 * The two coloured-text pairs that pass AA on BOTH grounds: the red of an
 * error and the amber of a warning. They are the `danger` and `wait` inks of
 * `lib/statusVisual.ts`, where the measurements live, aliased here under the
 * names every pane already imports. Never write the steps by hand at a call
 * site: the right one is not the same in the two themes (700/800 in light, 400
 * in dark), and whoever picks one gets half the cases wrong.
 */
export const DANGER_TEXT = STATUS_INK.danger;
export const WARNING_TEXT = STATUS_INK.wait;

/**
 * Il verde dello stato «tutto a posto», misurato come i suoi fratelli — ma sul
 * fondo VERO, cioè col velo `/15` già steso sotto.
 *
 * Il velo è il punto. Un velo del 15% della stessa tinta sposta il fondo VERSO
 * il testo, quindi misurare su bianco puro conta un contrasto che a video non
 * c'è. Su questa scala la scelta ovvia sbaglia:
 *   green-600 su green-500/15  2,81 · 7,79   → il valore in uso, sotto di quasi la metà
 *   green-700 su green-500/15  4,32 · 7,79   → manca la soglia per un pelo
 *   green-800 su green-500/15  6,20 · 7,79   → giusto in entrambi i temi
 * Soglia 4,5:1: questi chip sono da 11px, cioè testo normale, non testo grande.
 */
export const SUCCESS_TEXT = 'text-green-800 dark:text-green-400';

/**
 * Il tono «attivo» dei chip del pane browser (toggle motore/render, hint
 * co-browse) usava `text-primary` (`#0066ff`) grezzo, senza passare dal
 * fratello misurato qui sopra. Sul velo `bg-primary/15` che quei chip
 * disegnano sotto, in tema chiaro fa 3,90:1 — sotto la soglia 4,5 dei suoi
 * 11px. Misurato con lo stesso metodo (canvas per convertire l'oklch di
 * Tailwind, veil composto sul bianco):
 *   text-primary (attuale)  3,90  → sotto
 *   blue-700                5,51  → sopra
 *   blue-800                7,12  → sopra, stesso gradino di SUCCESS_TEXT
 * In dark it names `primary-dark` itself (5.68 on these chips). The rule
 * `.dark .text-primary` of `index.css` retints the bare class only: written as
 * `dark:text-primary` it never matched, and the text stayed `#0066ff`, 3.26.
 */
export const ACTIVE_TEXT = 'text-blue-800 dark:text-primary-dark';

/** Destructive variant of POPOVER_ITEM (delete / clear / discard). Stesso ritmo
 *  verticale del suo fratello non distruttivo: se divergessero, un menu con una
 *  voce rossa avrebbe una riga più bassa delle altre. */
export const POPOVER_ITEM_DANGER =
  `w-full flex items-center gap-2 px-3 py-1.5 coarse:py-3 text-left text-compact coarse:text-body-lg ${DANGER_TEXT} hover:bg-red-600/10 transition-colors`;

/** A search hit inside a result (`<mark>`): the yellow it always had, now a token (`--search-hit`). */
export const SEARCH_HIT = 'bg-search-hit text-inherit';

/** Hairline separator between menu groups. */
export const POPOVER_DIVIDER = 'my-1 h-px bg-app-border';

/**
 * How tall a phone's bottom sheet may grow. A flat `100dvh - 3rem` put its top
 * 48px from the edge, which is UNDER the status bar wherever the page runs
 * edge to edge (Safari with `viewport-fit=cover`: the inset is 47 to 62):
 * the grabber and the sheet's title were cut by the safe area. The sheet now
 * stops 12px below the inset, and keeps the 3rem where there is none.
 */
export const MOBILE_SHEET_MAX_H = 'calc(var(--visible-h) - max(3rem, var(--sat) + 12px))';

/**
 * Mobile bottom-sheet variant (DropdownPortal's mobile path): pinned to the
 * bottom edge, only the top corners rounded, top border only. Combine with the
 * call site's safe-area padding.
 */
export const POPOVER_SHEET =
  'glass-surface popover-more border-t border-app-border rounded-t-xl shadow-lg py-2 bottom-sheet';
