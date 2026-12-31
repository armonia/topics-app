import { useRef, useState, useContext, useEffect, useLayoutEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { DialogLayerContext } from '../../lib/dialogLayer';
import { useMobile } from '../../hooks/useMobile';
import { useDismissable } from '../../hooks/useDismissable';
import { firstMenuItem, openingField, useMenuKeyboard } from '../../hooks/useMenuKeyboard';
import { useSheetDrag } from '../../hooks/useSheetDrag';
import { SheetGrabber } from './SheetGrabber';
import { DoorSheet, DoorSheetBody, DoorSheetHeader } from './DoorSheet';
// Import RELATIVI e non `@/lib/...`: l'alias lo risolve Vite, `bun test` no. Da
// quando `Shared/Select` (che passa di qui) è usato dalle Impostazioni e dai
// modali, questo file entra nel grafo che i test unitari importano davvero —
// e con l'alias due suite morivano su «Cannot find module» prima di eseguire
// una riga.
import { flushLeft, naturalHeight, placePanel } from '../../lib/popoverPosition';
import { toFixed } from '../../lib/fixedFrame';
import { useOnScreenKeyboard } from '../../lib/onScreenKeyboard';
import { MOBILE_SHEET_MAX_H, POPOVER_PANEL, POPOVER_SURFACE, POPOVER_SHEET, Z_POPOVER, menuWidthCss, type MenuWidth } from '../../lib/popoverStyles';
import { LevelFrame } from './LevelFrame';
import { LevelInsideContext } from './levelFrameContext';
import { useExitGhost } from '../../lib/exitGhost';
import { keepSystemMenuOffPanel } from '../../lib/contextMenuOrigin';

/**
 * Menu — the ONE anchored-popover primitive. Every custom menu / dropdown in the
 * app should route through here (directly or via the `DropdownPortal` wrapper) so
 * they all inherit, for free and identically:
 *   - a portal to <body> (escapes parent `overflow`/stacking contexts),
 *   - viewport-aware placement with flip-above + horizontal clamp (`placePanel`),
 *   - the `useDismissable` contract (outside-pointer close, Escape, focus-restore),
 *   - roving keyboard nav (Arrow/Home/End) over real focusable items (hooks/useMenuKeyboard),
 *   - `role="menu"`/`"listbox"` + `.glass-surface` — the double marker
 *     `browserOcclusion.OVERLAY_SELECTOR` needs to lift the menu over native panes,
 *   - the mobile bottom-sheet, and the tokenised `Z_POPOVER` layer.
 *
 * Look is unchanged: it reuses the canonical `POPOVER_SURFACE`/`POPOVER_SHEET`.
 */

// La selezione delle righe navigabili vive in `hooks/useMenuKeyboard` insieme
// alla regola che la usa — qui c'era una copia, e una regola in due posti è una
// regola che diverge.

export interface MenuProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  children: React.ReactNode;
  /** Which trigger edge the menu aligns to (default 'left'). */
  align?: 'left' | 'right';
  /** Which side of the trigger the panel opens on: 'bottom' (dropdown, default)
   *  'right' (submenu: beside the trigger, top edges aligned, flipping left) or
   *  'top' (above it when it fits: a control at the foot of its pane). */
  side?: 'bottom' | 'right' | 'top';
  /** Gap in px between trigger and panel (default 4). */
  gap?: number;
  /** Container role — 'menu' for action menus, 'listbox' for pickers, 'dialog'
   *  for a panel that holds a form (fields are not menu items). Default 'menu'. */
  role?: 'menu' | 'listbox' | 'dialog' | 'group' | 'tooltip';
  /** Desktop width, a role of the one scale (`MENU_WIDTH`, default 'menu'). On
   *  the phone the panel is a sheet and takes the whole width. */
  width?: MenuWidth;
  /** Extra class names appended to the desktop panel. */
  className?: string;
  /** Let the panel own its focus + keyboard (e.g. a search field + custom list).
   *  Disables the container auto-focus and roving-tabindex. Default false. */
  unmanagedFocus?: boolean;
  /** Return focus to the trigger on close (default true). */
  restoreFocus?: boolean;
  /** Return it to `anchorRef` itself, whatever had the focus on open: a level
   *  goes back to the row it was opened from. */
  restoreToAnchor?: boolean;
  /** Extra nodes that count as "inside" for dismissal (nested panels/menus). */
  extraRefs?: Array<React.RefObject<HTMLElement | null>>;
  /** `data-testid` sul pannello. Serve ai call-site il cui pannello è già un
   *  contratto per i test (es. `pane-add-menu`, atteso da 16 spec E2E): senza,
   *  adottare la primitiva significherebbe romperli tutti. */
  testId?: string;
  /** Etichetta accessibile del menu (`aria-label` sul pannello). */
  ariaLabel?: string;
  /** false = aprendosi NON chiude gli altri popover (sotto-superficie). */
  exclusive?: boolean;
  /** Who opened this menu, written on the panel as `data-popover-owner`. The
   *  panel is portalled to <body>, so a surface that must tell "a click in a
   *  popover I opened" from "a click in some other popover" cannot ask the DOM
   *  tree: it asks this mark (`TabSheetBody`). */
  owner?: string;
  /** Where the focus goes once the panel is placed: the panel itself (default,
   *  no ring for a mouse user), its first row, for a level opened from the
   *  keyboard (`SubmenuItem`), or the row that is the current choice. */
  initialFocus?: 'panel' | 'first' | 'checked';
  /** The panel lays its own content out: no `py-1` around a list of rows. */
  bare?: boolean;
  /** false = a press outside and Escape do not close it (a dialog it opened is
   *  being answered). Default true. */
  dismissable?: boolean;
  /** Extra `data-*` marks on the panel, for who looks it up from outside. */
  dataAttrs?: Record<string, string | boolean | undefined>;
  /** The panel hosting this one as a level, when it is not a `Menu`: a press
   *  there does not close this panel (`useDismissable` `hostRefs`). */
  hostRefs?: ReadonlyArray<{ readonly current: HTMLElement | null }>;
  /** Phone only: 'fit' hugs the content (default, every menu), 'door' is the
   *  one sheet of the bottom bar's doors (`DoorSheet`): fixed height, inset,
   *  concentric corners. 'none' stays anchored, with no veil: a list driven by
   *  a field of the page, which a sheet would cover. */
  sheet?: 'fit' | 'door' | 'none';
  /** The panel gives up height to the room beside its anchor, where a plain
   *  menu slides over it: a list that scrolls inside, under a bar in use. */
  shrinks?: boolean;
  /** Phone 'door' sheet: the header title. Without it the content brings
   *  its own `DoorSheetHeader` (the Waiting panel, which has tabs in it). */
  sheetTitle?: string;
  /** Accessible name of the header's close button. */
  closeLabel?: string;
}

export function Menu({
  open,
  anchorRef,
  onClose,
  children,
  align = 'left',
  side = 'bottom',
  gap,
  role = 'menu',
  width = 'menu',
  className = '',
  unmanagedFocus = false,
  restoreFocus = true,
  restoreToAnchor = false,
  extraRefs,
  testId,
  ariaLabel,
  exclusive = true,
  owner,
  initialFocus = 'panel',
  bare = false,
  dismissable = true,
  dataAttrs,
  hostRefs,
  sheet = 'fit',
  shrinks = false,
  sheetTitle,
  closeLabel,
}: MenuProps) {
  const { isMobile } = useMobile();
  const keyboardUp = useOnScreenKeyboard();
  const asSheet = isMobile && sheet !== 'none';
  const dialogLayer = useContext(DialogLayerContext);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number | null } | null>(null);
  /** The panel as last seen uncut: its height, and the `max-h` of its own. */
  const wholeRef = useRef({ height: 0, max: Infinity });

  // Il foglio dal basso si spinge giù col dito (hooks/useSheetDrag). Sul
  // cartellino ancorato del desktop non c'è niente da trascinare.
  useSheetDrag({ enabled: open && asSheet, sheetRef: panelRef, scrimRef, onClose });

  // Dismissal: trigger + panel (+ any caller sub-panels) are "inside".
  useDismissable({
    open: open && dismissable,
    onClose,
    refs: [anchorRef, panelRef, ...(extraRefs ?? [])],
    restoreFocus,
    restoreToAnchor,
    exclusive,
    hostRefs,
  });

  // A menu as wide as the sidebar row it stands on starts at that row's edge.
  const across = typeof width === 'object' && 'sidebar' in width;
  const reposition = useCallback(() => {
    const anchor = anchorRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;
    // Nothing to hang from. A panel its page drives goes with it: that page is
    // not on screen. A menu stays where it opened: a row's button is there only
    // under the pointer, and it is gone while the pointer walks to the menu.
    if (anchor.getClientRects().length === 0) { if (sheet === 'none') setPos(null); return; }
    const p = panel.getBoundingClientRect();
    const cut = parseFloat(panel.style.maxHeight) || null;
    if (cut === null) wholeRef.current = { height: p.height, max: parseFloat(getComputedStyle(panel).maxHeight) || Infinity };
    const height = naturalHeight({ height: p.height, scroll: panel.scrollHeight + panel.offsetHeight - panel.clientHeight }, cut, wholeRef.current);
    const row = anchor.getBoundingClientRect();
    const { maxHeight, ...at } = placePanel(row, { width: p.width, height }, { align, side, gap, cuts: shrinks || keyboardUp || side === 'top' });
    setPos({ ...toFixed(across ? { ...at, left: flushLeft(row, p.width, at.left) } : at), maxHeight });
  }, [anchorRef, align, side, gap, keyboardUp, sheet, shrinks, across]);

  // Measure the real panel and place it BEFORE paint; keep it placed while open.
  useLayoutEffect(() => {
    if (!open || asSheet) {
      // Clear the measured position when hidden so the next open re-measures
      // from scratch; paired with reposition()'s measure below.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPos(null);
      return;
    }
    reposition();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    // AND WHEN THE PANEL ITSELF GROWS, which is not a resize of the window.
    //
    // The placement is computed from the panel as it is at that instant. A
    // panel whose content arrives later — a `lazy` child behind a Suspense
    // fallback is the common one — is measured while it holds the fallback,
    // placed on the trigger's top, and then grows downward with nobody
    // looking. Measured on 1280x800: the machine level of the user menu opened
    // three rows tall, the real panel landed a beat later, and the restart
    // button ended up below the bottom edge with nothing to scroll — the
    // clamp in `placeBeside` had already run against the wrong height.
    const observer = new ResizeObserver(() => reposition());
    if (panelRef.current) observer.observe(panelRef.current);
    // And the anchor: a composer grows with its text under a panel hung above it.
    if (anchorRef.current) observer.observe(anchorRef.current);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
    // `keyboardUp`: the on-screen keyboard moves the anchor and the room under it.
  }, [open, asSheet, reposition, anchorRef, keyboardUp]);

  // Move focus INTO the menu on open (container, tabIndex=-1) so Arrow keys work
  // and screen readers announce it — no per-item ring for mouse users.
  //
  // ONLY ONCE THE PANEL IS PLACED. On the first commit the panel is still
  // `visibility: hidden` (the layout effect above has yet to measure it), and a
  // hidden element silently refuses `focus()`: the call ran, nothing happened,
  // and a submenu opened from the keyboard left the focus on its trigger. So
  // the effect waits for the position, which flips from null exactly once per
  // open (it is cleared on close), and does not fire again on reposition.
  const placed = pos !== null;
  useEffect(() => {
    if (!open || unmanagedFocus || asSheet || !placed) return;
    const panel = panelRef.current;
    if (!panel) return;
    const target = openingField(panel) ?? (initialFocus === 'first' ? firstMenuItem(panel) : null)
      ?? (initialFocus === 'checked' ? panel.querySelector<HTMLElement>('[aria-checked="true"]') : null);
    (target ?? panel).focus({ preventScroll: true });
  }, [open, unmanagedFocus, asSheet, placed, initialFocus]);

  const onKeyDown = useMenuKeyboard({ panelRef, enabled: !unmanagedFocus });

  // On close the anchored card fades out (lib/exitGhost); the phone sheet
  // slides back down and its scrim fades with it, instead of both vanishing in
  // one frame.
  useExitGhost(panelRef, open, asSheet ? 'sheet' : 'popover');
  useExitGhost(scrimRef, open && asSheet, 'modal');

  if (!open) return null;
  const content = <LevelInsideContext.Provider value={false}><LevelFrame width={width}>{children}</LevelFrame></LevelInsideContext.Provider>;

  return createPortal(
    <>
      {/* Il velo del foglio dal basso era TRASPARENTE — nessuno sfondo — quindi
          non c'era niente a staccarlo dalla pagina. Da quando su mobile le
          superfici di base collassano in una sola, il foglio dipinge il pixel
          del suo fondo e resterebbe in piedi sul solo bordo (misurato: 1,04:1 in
          chiaro; in scuro l'ombra è nero su quasi-nero e non aiuta). Il gemello
          in `ChatInput` usa lo stesso velo (`bg-scrim`) da sempre: qui mancava e basta. */}
      {asSheet && (
        // On the popover plane, not just under it: a level opened from a
        // sheet is a sheet over that sheet (SubmenuItem), and with the veil a
        // step below the parent stayed lit. Same colour, two grabbers, the
        // parent's rows peeking over the child's top: it read as one broken
        // sheet. Drawn first in this portal, so it still sits under its own
        // panel and over everything opened before it.
        <div ref={scrimRef} className="fixed inset-0 bg-scrim modal-backdrop-enter" style={{ zIndex: Z_POPOVER }} onClick={onClose} />
      )}
      {asSheet && sheet === 'door' ? (
        <DoorSheet
          panelRef={panelRef}
          role={role}
          ariaLabel={ariaLabel}
          testId={testId}
          onKeyDown={onKeyDown}
          onContextMenu={keepSystemMenuOffPanel}
          dataAttrs={{ 'data-popover': '', 'data-popover-owner': owner }}
        >
          {sheetTitle ? (
            <>
              <DoorSheetHeader title={sheetTitle} onClose={onClose} closeLabel={closeLabel} />
              <DoorSheetBody className={`py-1 ${className}`}>{content}</DoorSheetBody>
            </>
          ) : content}
        </DoorSheet>
      ) : (
      <div
        ref={panelRef}
        role={role}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        // No system menu over (or under) ours: see `lib/contextMenuOrigin`.
        onContextMenu={keepSystemMenuOffPanel}
        data-testid={testId}
        // Marchio STABILE «questo è un menu fluttuante», per chi deve
        // distinguere il fuoco dentro un popover dal fuoco su un campo della
        // pagina. Il pannello è portalato su <body>, quindi un `closest()`
        // sull'ospite React non lo trova mai: senza questo marchio la board
        // scambiava la casella di ricerca del picker progetto per «l'utente sta
        // scrivendo altrove» e SMONTAVA il composer che ospitava il menu — il
        // popover spariva sotto il primo carattere digitato.
        data-popover=""
        data-popover-owner={owner}
        {...dataAttrs}
        aria-label={ariaLabel}
        className={
          asSheet
            // Tetto e scroll: senza, il foglio dal basso cresce verso l'ALTO
            // oltre lo schermo e le prime voci diventano irraggiungibili —
            // `html, body, #root` hanno `overflow: hidden`, quindi non c'e'
            // nessun modo di recuperarle. Caso vero: il menu di overflow della
            // riga progetto, 10 voci, reso SOLO su tocco: 475px contro i ~390
            // di un telefono in orizzontale.
            //
            // `100dvh` e non una frazione fissa: `70vh` taglierebbe anche in
            // verticale, dove oggi il menu si vede intero. `overscroll-contain`
            // e' obbligatorio perche' gli antenati hanno gia'
            // `overscroll-behavior-y: contain`: senza, il rubber-band di iOS
            // annulla il gesto di scorrimento.
            //
            // E `className` ANCHE qui: era concatenato solo nel ramo desktop,
            // quindi le larghezze che i chiamanti passano (`max-w-[460px]`,
            // `w-[420px]`, `w-48`) erano gia' oggi silenziosamente morte sotto
            // i 768px. Il tetto e lo scroll pero' NON stanno in classe ma nello
            // stile qui sotto: uno dei chiamanti passa `overflow-hidden`, e fra
            // due utility dello stesso layer a vincere e' l'ordine nel foglio
            // generato, non quello nell'attributo. Lo stile inline non ha
            // questa ambiguita'.
            ? `fixed bottom-(--visible-bottom) left-0 right-0 ${POPOVER_SHEET} outline-none overscroll-contain ${className}`
            : `${bare ? POPOVER_PANEL : POPOVER_SURFACE} wrap-break-word outline-none ${className}`
        }
        style={
          asSheet
            ? {
                zIndex: Z_POPOVER,
                paddingBottom: 'max(var(--sab), 8px)',
                maxHeight: MOBILE_SHEET_MAX_H,
                overflowY: 'auto',
              }
            : {
                position: 'fixed',
                top: pos?.top ?? -9999,
                left: pos?.left ?? -9999,
                width: menuWidthCss(width),
                ...(pos?.maxHeight ? { maxHeight: pos.maxHeight, overflowY: 'auto' as const } : null),
                zIndex: Z_POPOVER,
                // Hidden for the one layout pass before we've measured, so the
                // menu never flashes at the guess position.
                visibility: pos ? 'visible' : 'hidden',
              }
        }
      >
        {asSheet && <SheetGrabber />}
        {content}
      </div>
      )}
    </>,
    dialogLayer ?? document.body,
  );
}
