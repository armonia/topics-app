import { useEffect, useRef } from 'react';
import { dialogKey, keyFocusOf, keyPress, type MainKey } from '../lib/answerKeys';
import { lastFocusedOutside } from '../lib/focusTrail';
import { swallowHeldEnter } from '../lib/heldEnter';
import { closeAllPopovers, openPopoverCount, shelterOpenPopovers } from '../lib/popoverRegistry';

/**
 * useModalDialog — UN contratto per i modali a schermo intero, come
 * `useDismissable` lo è per menu e popover. Tre cose che ogni dialogo dovrebbe
 * avere e che quasi nessuno aveva:
 *
 *   1. **Escape chiude.** Impostazioni, roster agenti, editor di profilo e
 *      pannello di assegnazione si chiudevano SOLO con la X: nessuno ascoltava
 *      Escape, e in tre casi su quattro nemmeno il click sul velo funzionava.
 *   2. **Il tasto Tab resta dentro.** Senza trappola, Tab esce dal dialogo e va
 *      a passeggiare sulla pagina sotto — che è coperta e non si vede: da
 *      tastiera il focus sparisce e non si sa più dove si è.
 *   3. **Il focus torna da dove è partito.** Alla chiusura il focus rientra
 *      sull'elemento che aveva aperto il dialogo, non sul `<body>`.
 *
 * **Annidamento.** I dialoghi si annidano (il roster apre l'editor di profilo):
 * se ogni istanza rispondesse a Escape, un solo tasto li chiuderebbe tutti. C'è
 * quindi una pila a livello di modulo — risponde SOLO quello in cima, esattamente
 * come si aspetta chi preme Escape.
 *
 * Escape viene ascoltato in capture su `window` e ferma la propagazione: il
 * gestore globale delle scorciatoie è registrato prima (in capture, sempre su
 * `window`), quindi un `stopPropagation` dal DOM del dialogo arriverebbe tardi.
 * Il ramo "interrompi il turno dell'AI" di `useKeyboardShortcuts` è comunque
 * protetto a monte da `hasOpenModalSurface()` — questa è la seconda cintura,
 * quella che fa CHIUDERE il dialogo invece di limitarsi a non fare danni.
 */

/** Pila dei dialoghi aperti: l'ultimo è quello in cima. */
const stack: symbol[] = [];

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function focusableWithin(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    // A roving group keeps its other options at -1. The one in focus counts anyway, or Tab would lose its place.
    (el) => el.getClientRects().length > 0 && el.getAttribute('aria-hidden') !== 'true' && (!(el.tabIndex < 0) || el === document.activeElement),
  );
}

/**
 * A group of choices is ONE stop of Tab, as the browser does by itself: the one
 * in focus, or the chosen one, or the first. The trap walks the elements on its
 * own, so it has to know it.
 */
export function oneStopPerGroup<T>(items: readonly T[], active: T | null, groupOf: (item: T) => unknown, isChosen: (item: T) => boolean): T[] {
  const stops = new Map<unknown, T>();
  for (const item of items) {
    const group = groupOf(item);
    if (group == null) continue;
    const held = stops.get(group);
    if (held === undefined || item === active || (held !== active && isChosen(item))) stops.set(group, item);
  }
  return items.filter((item) => { const group = groupOf(item); return group == null || stops.get(group) === item; });
}

const isRadio = (el: HTMLElement): el is HTMLInputElement => el instanceof HTMLInputElement && el.type === 'radio';

/** Not the close button when there is anything else: Enter right after the opening would shut the dialog. */
function firstStop(panel: HTMLElement): HTMLElement {
  const items = focusableWithin(panel);
  return items.find((el) => !el.hasAttribute('data-dialog-close')) ?? items[0] ?? panel;
}

const mainAnswerOf = (panel: HTMLElement) => panel.querySelector<HTMLButtonElement>('[data-main-answer]');

/**
 * The first field, or the card itself when the first stop is a button and the
 * dialog has a main answer: on the button, Enter would press it and the answer
 * whose key the footer shows would not be given.
 */
function openingFocus(panel: HTMLElement): HTMLElement {
  const first = firstStop(panel);
  return mainAnswerOf(panel) && keyFocusOf(first) === 'button' ? panel : first;
}

/**
 * Dove mandare il focus quando si preme Tab dentro un dialogo.
 *
 * Every step is ours, the ones in the middle too. Leaving those to the browser
 * assumed Tab stops on each button: WebKit on macOS skips buttons unless the
 * system's keyboard navigation is on, so from the last button Shift+Tab looked
 * for a text field and landed in the page under the veil.
 *
 * `active === null` = the focus is on none of the card's elements, as when it
 * rests on the card itself at the opening: Tab goes IN. `null` back = nothing
 * to focus.
 *
 * Generico e senza DOM apposta: è la regola, e la regola si testa da sola.
 */
export function nextTrapFocus<T>(items: readonly T[], active: T | null, shiftKey: boolean): T | null {
  if (items.length === 0) return null;
  const first = items[0];
  const last = items[items.length - 1];
  if (active === null) return shiftKey ? last : first;
  const i = items.indexOf(active);
  if (shiftKey) return i <= 0 ? last : items[i - 1];
  return i === -1 || i === items.length - 1 ? first : items[i + 1];
}

export interface UseModalDialogOptions {
  /** false = dialogo smontato/chiuso: nessun listener, nessuna voce nella pila. */
  open?: boolean;
  onClose: () => void;
  /** La CARD del dialogo (non il velo): confine della trappola del focus. */
  panelRef: React.RefObject<HTMLElement | null>;
  /** Dove mandare il focus all'apertura. Default: il primo elemento
   *  focalizzabile della card, o la card stessa. */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** Chiudere su Escape (default true). */
  closeOnEscape?: boolean;
  /** A dialog ASKED BY a popover (a confirmation from a level of the user
   *  menu) keeps the popovers open and is part of them while it is up: this is
   *  the node they treat as inside (the veil included, so a press on it cancels
   *  the question without closing the menu). Absent = clear every popover, as
   *  any modal does. */
  shelterRef?: React.RefObject<HTMLElement | null>;
}

export function useModalDialog({
  open = true,
  onClose,
  panelRef,
  initialFocusRef,
  closeOnEscape = true,
  shelterRef,
}: UseModalDialogOptions): void {
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });

  // Identità di QUESTA istanza nella pila: stabile per tutta la vita del hook.
  const idRef = useRef<symbol | null>(null);
  idRef.current ??= Symbol('modal');

  useEffect(() => {
    if (!open) return;
    const id = idRef.current!;
    stack.push(id);

    // Un modale sgombera i popover. Non è cosmesi: i due sistemi sono separati
    // (`useDismissable` per i menu, questa pila per i dialoghi), quindi un
    // dropdown aperto sopravviveva a ⌘K e restava a schermo SOPRA il velo —
    // orfano, senza più il contesto che lo aveva prodotto.
    // Unless a popover asked for this dialog (`shelterRef`): then the dialog is
    // part of that popover, and it stays.
    const releaseShelter = shelterRef ? shelterOpenPopovers(() => shelterRef.current) : null;
    if (!releaseShelter) closeAllPopovers();
    // The popovers this dialog lets stay up: the ones that asked for it.
    const popoversAtOpen = openPopoverCount();

    const restoreTo = document.activeElement as HTMLElement | null;
    // Il nodo della card COM'ERA all'apertura: alla pulizia il ref può essere
    // già stato azzerato da React, e senza questa copia il controllo "il focus
    // è ancora dentro?" direbbe sempre di no.
    const panelAtOpen = panelRef.current;

    // Focus iniziale: senza, la tastiera parte dal `<body>` e il primo Tab
    // finisce nella pagina sotto invece che nel dialogo.
    const target = initialFocusRef?.current ?? (panelRef.current ? openingFocus(panelRef.current) : null);
    const openedAt = performance.now();
    // A button that took the focus at the opening was not chosen by the person: Enter is still the main answer's.
    let unchosen: Element | null = target;
    if (target) {
      // La card non è focalizzabile di suo: rendila tale per il tempo che serve
      // (tabIndex -1 = raggiungibile via focus(), non via Tab).
      if (target === panelRef.current && !target.hasAttribute('tabindex')) target.tabIndex = -1;
      target.focus();
    }

    const onKey = (e: KeyboardEvent) => {
      // Solo il dialogo in cima risponde: altrimenti Escape ne chiuderebbe due.
      if (stack[stack.length - 1] !== id) return;

      if (closeOnEscape && e.key === 'Escape') {
        // A popover opened INSIDE the dialog (the model selector in the chat
        // settings, a Select) takes this Escape: it listens on `document`,
        // after this `window` listener, and closing the dialog here took the
        // popover down with it and sent the focus out of the dialog.
        if (openPopoverCount() > popoversAtOpen) return;
        e.stopPropagation();
        e.preventDefault();
        // Held down, it would close the dialog below too.
        if (!e.repeat) onCloseRef.current();
        return;
      }

      const panel = panelRef.current;
      if (!panel) return;
      if (e.key === 'Enter') {
        const focused = document.activeElement;
        const outside = focused && focused !== document.body && !panel.contains(focused);
        // The key belongs to a popover opened inside, or to something above the dialog.
        if (outside || openPopoverCount() > popoversAtOpen) return;
        const main = mainAnswerOf(panel);
        const act = dialogKey(keyPress(e), {
          focus: focused === unchosen && keyFocusOf(focused) === 'button' ? 'none' : keyFocusOf(focused),
          openForMs: performance.now() - openedAt,
          main: main && { key: main.dataset.mainAnswer as MainKey, disabled: main.disabled || main.getAttribute('aria-disabled') === 'true' },
        });
        if (act === 'pass') return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (act === 'confirm') { swallowHeldEnter(); main?.click(); }
        return;
      }
      if (e.key !== 'Tab') return;
      unchosen = null;
      const items = focusableWithin(panel);
      if (items.length === 0) {
        // Nessun elemento focalizzabile: il Tab non deve comunque uscire.
        e.preventDefault();
        return;
      }
      const raw = document.activeElement as HTMLElement | null;
      // La card stessa (tabIndex -1, focus iniziale) conta come "fuori": da lì
      // il Tab deve entrare nel primo elemento, non uscire dal dialogo.
      const active = raw && raw !== panel && panel.contains(raw) ? raw : null;
      // A field with a use of its own for Tab (⌘K): moving first, the focus passed
      // through the next control and left its tip over what Tab opened.
      if (active?.dataset.ownTab !== undefined && !e.shiftKey) return;
      const stops = oneStopPerGroup(items, active, (el) => (isRadio(el) ? el.name : null), (el) => isRadio(el) && el.checked);
      const target = nextTrapFocus(stops, active, e.shiftKey);
      if (target) { e.preventDefault(); target.focus(); }
    };

    window.addEventListener('keydown', onKey, true);
    return () => {
      releaseShelter?.();
      window.removeEventListener('keydown', onKey, true);
      const i = stack.lastIndexOf(id);
      if (i !== -1) stack.splice(i, 1);
      // Restituisci il focus solo se è ancora dentro il dialogo (o in nessun
      // posto): se l'utente l'ha già spostato altrove, non glielo si strappa.
      const active = document.activeElement as HTMLElement | null;
      const stillInside = !active || active === document.body || !!panelAtOpen?.contains(active);
      if (!stillInside) return;
      if (restoreTo?.isConnected && restoreTo !== document.body) restoreTo.focus();
      else lastFocusedOutside(panelAtOpen)?.focus({ preventScroll: true });
    };
    // `initialFocusRef`/`panelRef` sono ref stabili; `onClose` passa dal mirror.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, closeOnEscape]);
}
