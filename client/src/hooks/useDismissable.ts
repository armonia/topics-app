import { useCallback, useEffect, useRef } from 'react';
import { descendantPopoverNodes, registerOpenPopover, shelteredNodes, subSurfaceNodes, type PopoverEntry } from '../lib/popoverRegistry';
import { swallowNextClick } from '../lib/outsidePress';
import { takeContextMenuOrigin } from '../lib/contextMenuOrigin';

/**
 * useDismissable — ONE dismissal contract for every custom menu / dropdown /
 * popover in the app: outside-pointer close, Escape close, and focus-restore to
 * the trigger. Before this hook each call-site hand-rolled its own listener,
 * diverging on three axes that caused real bugs:
 *   - `mousedown` (bubble) vs `pointerdown` (capture): the Settings sheet's
 *     mousedown→focus cycle could swallow a bubble listener, so a menu opened
 *     over it wouldn't close on outside click. Capture-phase `pointerdown` wins
 *     the race and also covers mouse+touch+pen in one listener.
 *   - Escape: many menus never handled it at all.
 *   - focus-restore: none restored focus to the trigger, so keyboard users lost
 *     their place on close.
 *
 * Contract:
 *   - pointerdown (capture) OR touchstart outside every ref in `refs` → onClose,
 *     e il `click` che segue quella pressione viene MANGIATO: chiudere è tutto
 *     ciò che quel gesto fa. Prima azionava anche l'elemento sotto il puntatore
 *     (`lib/outsidePress`).
 *   - keydown Escape (capture, stopPropagation) → onClose.
 *   - **uno alla volta**: aprendosi, questo popover chiude ogni altro popover
 *     aperto che non lo contenga (`lib/popoverRegistry`). Prima esisteva solo
 *     come effetto collaterale del `pointerdown` sul nuovo trigger, quindi ogni
 *     apertura da tastiera (⌘N) impilava invece di sostituire.
 *   - on the open→closed transition, if focus is still INSIDE the menu (or
 *     nowhere), return it to the trigger. If the user already moved focus
 *     elsewhere (outside click, tabbed away), leave it — never yank focus back.
 *
 * `refs` lists every node that counts as "inside" — the trigger AND the panel,
 * plus any sub-panels (rename fields, nested menus) that portal elsewhere.
 * `refs[0]` is treated as the trigger for focus-restore.
 */
export interface UseDismissableOptions {
  open: boolean;
  onClose: () => void;
  /** Nodes that must NOT trigger dismissal. refs[0] is the focus-restore trigger. */
  refs: Array<React.RefObject<HTMLElement | null>>;
  /** Return focus to the trigger on close (default true). Skipped when the user
   *  has already moved focus outside the menu. */
  restoreFocus?: boolean;
  /** Restore to `refs[0]` and not to what had the focus on open. For a level:
   *  opened by hover, the focus was on the host's panel, and going back one step
   *  means the row, not the top of the list. */
  restoreToAnchor?: boolean;
  /** false = aprendosi NON caccia gli altri popover. Per le sotto-superfici che
   *  devono convivere con quella che le ospita. Default true. */
  exclusive?: boolean;
  /** Nodes where a press neither closes this popover nor is eaten, without
   *  being part of it: the panel that HOSTS a level (the tab sheet). A press on
   *  another row of the host is a choice made there, and the host decides what
   *  it does; listed in `refs` instead they would make the host this popover's
   *  own node, and the registry would read every sibling level as its child. */
  hostRefs?: ReadonlyArray<{ readonly current: HTMLElement | null }>;
}

export function useDismissable({ open, onClose, refs, restoreFocus = true, restoreToAnchor = false, exclusive = true, hostRefs }: UseDismissableOptions): void {
  // Latest values without re-subscribing the document listeners each render.
  const onCloseRef = useRef(onClose);
  const refsRef = useRef(refs);
  const exclusiveRef = useRef(exclusive);
  const hostRefsRef = useRef(hostRefs);
  // Mirror in an effect (NOT during render) so the react-hooks/refs rule holds:
  // both are read only inside the effects/handlers below, which run after this
  // mirror commits. Declared first so it wins the commit-order race against the
  // `[open]` effect that reads refsRef.current synchronously on open.
  useEffect(() => {
    onCloseRef.current = onClose;
    refsRef.current = refs;
    exclusiveRef.current = exclusive;
    hostRefsRef.current = hostRefs;
  });

  // Element focused when the menu opened — the focus-restore target.
  const triggerRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (!open) return;
    // Snapshot the trigger: the element the user activated (activeElement at
    // open) is the truest restore target; fall back to the declared trigger.
    // `<body>` is not a target: WebKit (Safari, and the Tauri app) does not
    // focus a button on click, so after a mouse open `activeElement` is the
    // body, and "restoring" to it left the focus nowhere (DROP-02 on WebKit).
    //
    // A popover opened by a right-click (or a long press, or Shift+F10) has a
    // truer target still: the element the gesture hit. A right-click does not
    // move the focus, so `activeElement` there is whatever had it before (the
    // composer, the body), and the menus at the cursor had no trigger at all.
    // See `lib/contextMenuOrigin`.
    const active = document.activeElement as HTMLElement | null;
    triggerRef.current =
      (restoreToAnchor ? refsRef.current[0]?.current : null)
      ?? takeContextMenuOrigin()
      ?? (active && active !== document.body ? active : null)
      ?? refsRef.current[0]?.current
      ?? null;

    const inside = (t: Node): boolean => refsRef.current.some((r) => !!r.current?.contains(t));

    // Uno alla volta. `refs[0]` (il trigger dichiarato) e NON `activeElement`:
    // ⌘N parte spesso col fuoco già dentro un menu aperto, e activeElement
    // farebbe passare la palette per un figlio di quel menu — cioè li terrebbe
    // aperti entrambi, che è il bug. Vedi lib/popoverRegistry.
    const self: PopoverEntry = {
      close: () => onCloseRef.current(),
      trigger: () => refsRef.current[0]?.current ?? null,
      nodes: () => refsRef.current.map((r) => r.current),
      exclusive: exclusiveRef.current,
    };
    const unregister = registerOpenPopover(self);

    const onPointer = (e: Event) => {
      const t = e.target as Node | null;
      if (t && inside(t)) return;
      // The panel that hosts this level: see `hostRefs`.
      if (t && hostRefsRef.current?.some((r) => !!r.current?.contains(t))) return;
      // Una SOTTO-SUPERFICIE dichiarata (`exclusive: false`) conta come dentro
      // per tutti: un menu al cursore aperto da una riga di questo pannello
      // vive in un portal su `<body>`, quindi geometricamente è «fuori» — e
      // chiudersi qui vorrebbe dire smontarlo prima che il click arrivi alla
      // voce scelta. Vedi `lib/popoverRegistry.subSurfaceNodes`.
      if (t && subSurfaceNodes().some((n) => !!n && n.contains(t))) return;
      // And a CHILD popover (its trigger sits inside our refs) counts as inside
      // even when it is `exclusive`: the `Select` in the settings dropdown lives
      // in a portal on `<body>`, and closing here would unmount it before the
      // `click` reaches the chosen option. See
      // `lib/popoverRegistry.descendantPopoverNodes`.
      if (t && descendantPopoverNodes(self).some((n) => !!n && n.contains(t))) return;
      // And a confirmation this popover asked for: answering it is not
      // leaving. See `lib/popoverRegistry.shelterOpenPopovers`.
      if (t && shelteredNodes(self).some((n) => !!n && n.contains(t))) return;
      // Il gesto che chiude non fa anche l'altra cosa: il `click` che segue
      // questa pressione trova sotto il puntatore la pagina — che senza il
      // guardiano si aziona. Vedi `lib/outsidePress`.
      swallowNextClick();
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // With a child open, Escape closes the CHILD: both listen to the same
        // capture-phase `keydown`, and `stopPropagation` does not stop another
        // listener on the same node, so without this line an Escape on the
        // model picker also closed the dropdown hosting it.
        if (descendantPopoverNodes(self).length > 0) return;
        // A menu at the cursor, opened from a row of this panel, has no trigger inside it: it is a declared sub-surface,
        // and the key is its own. Without this an Escape on the row's menu closed the whole bell under it.
        if (self.exclusive !== false && subSurfaceNodes().length > 0) return;
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    // Capture phase: fire before a target's own handler can stopPropagation
    // (Settings sheet) and before default focus moves settle.
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('touchstart', onPointer, { capture: true, passive: true });
    document.addEventListener('keydown', onKey, true);
    return () => {
      unregister();
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('touchstart', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, restoreToAnchor]);

  // Focus-restore on the open→closed transition, AND on an unmount while open.
  //
  // The second is how most cursor menus close: they are mounted as
  // `{menu && <ContextMenuPortal open … />}` and the close sets `menu` to null,
  // so `open` never goes false — the component just goes away, and the
  // transition below never ran. The focus stayed on <body>.
  const restoreFocusRef = useRef(restoreFocus);
  useEffect(() => { restoreFocusRef.current = restoreFocus; }, [restoreFocus]);
  const giveFocusBack = useCallback(() => {
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (!restoreFocusRef.current || !trigger) return;
    const active = document.activeElement as HTMLElement | null;
    const focusStillInMenu = refsRef.current.some((r) => !!(active && r.current?.contains(active)));
    // Only reclaim focus if the close itself is what orphaned it (focus was
    // still in the menu, or on <body>/null). If the user moved focus out, honour it.
    if (!active || active === document.body || focusStillInMenu) {
      trigger.focus();
    }
  }, []);

  useEffect(() => {
    if (wasOpen.current && !open) giveFocusBack();
    wasOpen.current = open;
  }, [open, giveFocusBack]);

  useEffect(() => () => {
    if (wasOpen.current) giveFocusBack();
  }, [giveFocusBack]);
}
