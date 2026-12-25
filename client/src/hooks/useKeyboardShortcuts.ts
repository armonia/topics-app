/**
 * useKeyboardShortcuts — App-wide keyboard handler with the ref-mirror
 * pattern (CRITIQUE C2 fix).
 *
 * Today's keyboard listener re-mounts on every panel focus / topic
 * load / modal toggle because the effect deps include focusedPanelId,
 * openPanels, topics, and four modal flags — each of which changes
 * independently of the handler's actual identity.
 *
 * The fix is NOT just file extraction. The real fix is: mirror every
 * read-on-event-only value (focused pane, open panels, topics list,
 * focused project path, four modal snapshots) into refs via no-deps
 * useEffects, then read them via `.current` inside the handler. The
 * keydown listener then registers ONCE on mount with deps containing
 * only stable callbacks — no churn on focus/open changes.
 *
 * Also owns the `open-all-boards` custom event listener.
 */

import { stepPrompt } from '../state/promptStep';
import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type { UtilityPanelType } from '../state/pane/adapters/utilityPanelId';
import { isDesktop, isTauri } from '../lib/shell';
import { reloadAllWindows } from '../lib/shell/app';
import { hasOpenModalSurface } from '../lib/modalSurface';
import { openUserMenu } from '../lib/openUserMenu';
import { leaveRenameField } from '../state/inlineRename';
import type { Topic } from '../types';
import { undo as undoUndo, redo as undoRedo, isTextInputFocused, isRawKeySurfaceFocused } from '../contexts/UndoContext';
import { cancelLatestPendingClose } from '../contexts/PendingActionContext';
import { isProjectPaneId, getProjectPathFromPaneId, sessionKeyForPaneId, type ClosedTabRecord } from '../state/pane/adapters';
import { OPEN_ADD_PALETTE_EVENT } from '../components/Shared/PaneAddMenu';
import { arrowDirection, cellBoxesOnScreen, neighborCell } from '../components/Layout/splitKeyboard';
import type { ZoomScope } from '../components/Layout/zoomScope';
import { paneZoomActions } from '../state/paneZoom';
import { NEXT_WAITING_EVENT } from '../state/waitingQueue';
import { OPEN_INBOX_EVENT } from '../lib/inboxEvents';
import { closeFind, isFindOpen, openFind, resolveFindPane, runFindFallback, stepFind } from '../state/findRegistry';
import { usesCtrl } from '../lib/shortcutLabel';
import { projectRootOf } from '../state/projectRoots';

/**
 * "Zoom the conversation that has the focus" — asked from the keyboard.
 *
 * The hook sits at App level and knows a PANEL id, never a cell: the
 * availability predicate, the anchor and the scope that ends up stored all need
 * rows, an item map, the open panes, the topics and the terminal roster, which
 * only a tiling surface holds. So the chord does what ⌘W already does with
 * `close-focused-pane`: it announces the intent and the surface that owns the
 * focus answers.
 *
 * THE CONTRACT, for the two surfaces that listen (`PanelGrid`, and `GroupLayout`
 * once its `enableZoom` is on):
 *  · `detail.scope` is what the GESTURE asked for — `'cell'` with ⌥, `'derived'`
 *    without. It is NOT the scope to store: `resolveEntryScope` decides that,
 *    once, and it is the only place the degradation exists.
 *  · `detail.panelId` is the App-level focused panel, so the INNERMOST surface
 *    can claim the chord: a project window takes it when the id is its own, and
 *    the standalone grid stands down for a panel a project window has claimed.
 *  · the event is cancelable — a surface that handles it calls `preventDefault()`,
 *    and one that sees `defaultPrevented` already true does nothing.
 *  · nobody handling it is a legitimate outcome, not a failure: on a surface with
 *    a single live cell there is nothing to take away and the chord enlarges
 *    nothing (LAYOUT-34).
 */
export const TOGGLE_PANE_ZOOM_EVENT = 'topics:toggle-pane-zoom';

export interface TogglePaneZoomDetail {
  /** What the gesture asked for, never the scope that gets stored. */
  readonly scope: ZoomScope;
  /** The App-level focused panel, so the innermost surface can claim it. */
  readonly panelId: string | null;
}

export interface UseKeyboardShortcutsArgs {
  // Snapshots — mirrored into refs so the handler reads fresh state
  // without re-registering on every change.
  focusedPanelId: string | null;
  openPanels: string[];
  /** paneIds open inside each project window, keyed by projectPath. Used to
   *  flatten Cmd+1-9 across both top-level panels and project sub-panes. */
  projectOpenPanes: Record<string, string[]>;
  topics: Record<string, Topic>;
  focusedProjectPath: string | undefined;
  showSearch: boolean;
  showNewTopic: false | { projectPath?: string };
  showShortcuts: boolean;
  showFileSearch: false | { projectPaths: string[]; mode: 'name' | 'content' };
  /** Paid New Chat gate — when false, ⌘⇧N (New Topic modal) is inert (mirrored into a ref). */
  // Stable callbacks (must not change identity each render).
  handleClosePanel: (topicId: string) => void;
  toggleSidebar: () => void;
  handleOpenAsPage: (type: UtilityPanelType) => void;
  setFocusedPanelId: (id: string) => void;
  /** Reopen a previously-closed tab (stable identity). */
  handleReopenClosedTab: (record: ClosedTabRecord) => void;
  /** Recently-closed tabs, newest first. Snapshot — mirrored into a ref. */
  closedTabs: ClosedTabRecord[];
  /** Session-key selector — read fresh via ref, not mirrored as a snapshot. */
  isSessionStreaming: (sessionKey: string) => boolean;
  /** Aborts the current turn (SIGINT-style) without killing the session. */
  stopSession: (sessionKey: string) => Promise<boolean>;
  // Modal setters (React useState setters — stable identity).
  setShowSearch: Dispatch<SetStateAction<boolean>>;
  /** Palette scope — ⌘K apre 'all', ⌘⇧P apre 'projects' (salta a un progetto). */
  // 'history' is a scope the palette can be in but no shortcut opens directly:
  // the setter still has to admit it, or the two types stop matching.
  setSearchScope: Dispatch<SetStateAction<'all' | 'projects' | 'history'>>;
  setShowNewTopic: Dispatch<SetStateAction<false | { projectPath?: string }>>;
  setShowShortcuts: Dispatch<SetStateAction<boolean>>;
  setShowFileSearch: Dispatch<SetStateAction<false | { projectPaths: string[]; mode: 'name' | 'content' }>>;
}

/**
 * Build the flat ordered tab list used by Cmd+1-9. Each entry maps a global
 * index → either a top-level panel (no innerPaneId) or one project sub-pane
 * (panelId is the project's panelId, innerPaneId is the sub-pane).
 *
 * Top-level non-project panels contribute one slot each; project panels
 * contribute one slot per inner pane in the order reported by the project's
 * persistence layer. When projectOpenPanes is missing for a project (e.g.
 * the project hasn't mounted yet), we fall back to a single slot for the
 * project panel so Cmd+N at minimum still focuses it.
 */
function buildGlobalTabList(
  openPanels: string[],
  projectOpenPanes: Record<string, string[]>,
): Array<{ panelId: string; innerPaneId?: string }> {
  const list: Array<{ panelId: string; innerPaneId?: string }> = [];
  for (const panelId of openPanels) {
    if (isProjectPaneId(panelId)) {
      const projectPath = getProjectPathFromPaneId(panelId);
      const innerPanes = projectPath ? projectOpenPanes[projectPath] : undefined;
      if (innerPanes && innerPanes.length > 0) {
        for (const innerPaneId of innerPanes) {
          list.push({ panelId, innerPaneId });
        }
      } else {
        list.push({ panelId });
      }
    } else {
      list.push({ panelId });
    }
  }
  return list;
}

export function useKeyboardShortcuts(args: UseKeyboardShortcutsArgs): void {
  // ---- Mirror snapshots into refs (no-deps useEffects = every render) ----
  const focusedPanelIdRef = useRef(args.focusedPanelId);
  const openPanelsRef = useRef(args.openPanels);
  const projectOpenPanesRef = useRef(args.projectOpenPanes);
  const topicsRef = useRef(args.topics);
  const focusedProjectPathRef = useRef(args.focusedProjectPath);
  const closedTabsRef = useRef(args.closedTabs);
  const modalsRef = useRef({
    showSearch: args.showSearch,
    showNewTopic: args.showNewTopic,
    showShortcuts: args.showShortcuts,
    showFileSearch: args.showFileSearch,
  });
  useEffect(() => { focusedPanelIdRef.current = args.focusedPanelId; });
  useEffect(() => { openPanelsRef.current = args.openPanels; });
  useEffect(() => { projectOpenPanesRef.current = args.projectOpenPanes; });
  useEffect(() => { topicsRef.current = args.topics; });
  useEffect(() => { focusedProjectPathRef.current = args.focusedProjectPath; });
  useEffect(() => { closedTabsRef.current = args.closedTabs; });
  useEffect(() => {
    modalsRef.current = {
      showSearch: args.showSearch,
      showNewTopic: args.showNewTopic,
      showShortcuts: args.showShortcuts,
      showFileSearch: args.showFileSearch,
    };
  });

  // ---- Keyboard listener — registered ONCE on mount (modulo stable callback identity) ----
  const {
    handleClosePanel, toggleSidebar,
    setFocusedPanelId, handleReopenClosedTab,
    setShowSearch, setSearchScope, setShowNewTopic, setShowShortcuts, setShowFileSearch,
    isSessionStreaming, stopSession,
  } = args;

  useEffect(() => {
    /**
     * Il perimetro di ⌘P e ⇧⌘F: il progetto a FUOCO per primo, poi gli altri
     * APERTI come tab. È così che si lavora qui — un progetto per tab — e
     * cercare in uno solo quando ne hai tre aperti risponde «non c'è» di una
     * cosa che c'è nella tab accanto.
     *
     * Ripiego sui progetti noti dalle topic quando non c'è niente a fuoco:
     * meglio cercare da qualche parte che non aprire nulla e sembrare rotti.
     */
    const searchProjectPaths = (): string[] => {
      const focused = focusedProjectPathRef.current;
      const open = openPanelsRef.current
        .filter((id) => isProjectPaneId(id))
        .map((id) => getProjectPathFromPaneId(id))
        .filter(Boolean) as string[];
      const ordered = [...new Set([...(focused ? [focused] : []), ...open])];
      if (ordered.length > 0) return ordered;
      return [...new Set(Object.values(topicsRef.current).flatMap(t => (t.projectPath ? [projectRootOf(t.projectPath)] : [])))];
    };

    /** ⌘P = per nome, ⇧⌘F = nel contenuto. Stessa superficie, due modi. */
    const toggleFileSearch = (mode: 'name' | 'content') => {
      setShowFileSearch(prev => {
        // Premere l'altro tasto mentre è già aperta CAMBIA modo invece di
        // chiudere: chiudere e riaprire per passare da nome a contenuto è
        // esattamente l'attrito che questa superficie unica toglie.
        if (prev) return prev.mode === mode ? false : { ...prev, mode };
        // With no project anywhere the surface still opens and SAYS so
        // (`FileSearch`): returning false here made ⌘P and ⌘F do nothing and
        // say nothing: looking broken, which the fallback above exists to avoid.
        return { projectPaths: searchProjectPaths(), mode };
      });
    };

    // Right-⌘ TAP (press & release, alone) → focus the task composer. Armed by
    // a bare MetaRight keydown; fires on its keyup only if nothing else happened
    // in between (another key, click, wheel, focus loss) and the tap was quick —
    // so right-⌘ held as a modifier (⌘C, ⌘click, ⌘tab) never triggers it.
    let rightCmdTapAt = 0;
    const disarmRightCmdTap = () => { rightCmdTapAt = 0; };

    // The pane of the last pointer press, for ⌘F with the keyboard on nothing.
    let lastPointerPane: string | null = null;
    const notePointerPane = (e: Event) => {
      const t = e.target instanceof Element ? e.target : null;
      lastPointerPane = t?.closest('[data-find-pane]')?.getAttribute('data-find-pane') ?? null;
    };

    /**
     * The pane a find chord is about: the one the keyboard is in, else the
     * focused tab (`data-focused`, the active pane of the focused group of the
     * focused surface), else the app-level panel. See `resolveFindPane`.
     */
    const findPaneOf = (e: KeyboardEvent): string | null => {
      let el: { closest(s: string): { getAttribute(n: string): string | null } | null } | null =
        e.target instanceof Element && e.target !== document.body && e.target !== document.documentElement
          ? e.target
          : null;
      // The keyboard on nothing after a click on text (a Markdown preview, a
      // transcript): the pane clicked last is the one in front of the person,
      // as long as it is still on screen. Not for the shell's synthetic keydown
      // (target `window`): a click into a native page fires no DOM pointerdown,
      // so the pane clicked last in the DOM is stale there, and the focused tab
      // below is the pane the page belongs to.
      const clicked = e.target === window ? null : lastPointerPane;
      if (!el && clicked &&document.querySelector<HTMLElement>(`[data-find-pane="${CSS.escape(clicked)}"]`)?.offsetParent) {
        el = { closest: () => ({ getAttribute: () => clicked }) };
      }
      const tabs = Array.from(document.querySelectorAll('[role="tab"][data-focused="true"][data-pane-id]'))
        .map((t) => t.getAttribute('data-pane-id'))
        .filter((id): id is string => !!id);
      return resolveFindPane(el, tabs, focusedPanelIdRef.current);
    };

    const handler = (e: KeyboardEvent) => {
      const isMod = e.metaKey || e.ctrlKey;

      if (e.code === 'MetaRight' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        rightCmdTapAt = Date.now();
      } else {
        // Any other key while (or before) the right-⌘ is down = it's a chord,
        // not a tap.
        rightCmdTapAt = 0;
      }

      // Cmd+Z / Cmd+Shift+Z — UI undo/redo
      if (isMod && (e.key === 'z' || e.key === 'Z')) {
        if (!isTextInputFocused(e.target)) {
          e.preventDefault();
          if (e.shiftKey) {
            undoRedo();
          } else {
            undoUndo();
          }
          return;
        }
      }

      // ⌘K — command palette (everything: topics, messages, files, actions).
      // Deliberately NOT gated on text-input focus: the palette is reachable
      // from anywhere, including a focused terminal (matches the old behavior).
      if (isMod && e.key === 'k') {
        e.preventDefault();
        setSearchScope('all');
        setShowSearch(prev => !prev);
        return;
      }

      // ⌘N — the centered "New…" add palette (the sidebar header's "+").
      // Event-based so the palette state stays inside <PaneAddMenu> — same
      // pattern as topics:open-project-picker. (Moved off ⌘J: ⌘N is the
      // natural "new" key; the desktop shell (Tauri) has no ⌘N of its own, so
      // the preventDefault leaves it to us. In a plain browser tab the browser
      // owns ⌘N; the desktop app is the primary target.) ⌘⇧N keeps the New
      // Topic modal.
      if (isMod && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        if (e.shiftKey) {
          setShowNewTopic({});
          return;
        }
        window.dispatchEvent(new CustomEvent(OPEN_ADD_PALETTE_EVENT));
        return;
      }

      // ⌘T — UNA CHAT NUOVA, secca. La stessa convenzione di ogni browser (e di
      // Dia, da cui arriva la richiesta): ⌘T apre la cosa che apri di più, senza
      // chiedere quale. ⌘N resta la palette «New…», che serve quando la cosa da
      // aprire NON è una chat — le due non si sostituiscono, si dividono il
      // lavoro: la scorciatoia secca per il 90% dei casi, la lista per il resto.
      //
      // Passa dal bus `topics:new-chat` che App già ascolta (lo usa il rimando
      // «nuova chat» del composer): nessuna callback nuova da tenere stabile, e
      // un solo punto in cui «crea una chat» è definito.
      //
      // `!e.shiftKey`: ⌘⇧T è «riapri la tab chiusa», e sta più sotto.
      if (isMod && !e.shiftKey && (e.key === 't' || e.key === 'T')) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('topics:new-chat'));
        return;
      }

      // ⌘⇧P — TROVA UN PROGETTO (la palette, pre-scopata su 'projects').
      //
      // Stava su ⌘F, che è la lettera sbagliata: in ogni applicazione del mondo
      // ⌘F vuol dire «cerca QUI DENTRO», non «cambia contesto». ⌘⇧P era libero
      // e in VS Code è già il tasto delle cose che si scelgono da un elenco.
      // Va controllato PRIMA di ⌘P: con Shift premuto `e.key` è 'P' maiuscola,
      // quindi i due rami non si sovrappongono, ma l'ordine rende esplicito che
      // il più specifico viene prima.
      if (isMod && e.shiftKey && (e.key === 'p' || e.key === 'P')) {
        e.preventDefault();
        setSearchScope('projects');
        setShowSearch(prev => !prev);
        return;
      }

      // ⌘P — apri un file per NOME (VS Code muscle memory).
      //
      // Fino al 2026-08-06 questo tasto si annunciava «Quick-open file» e apriva
      // un grep nel CONTENUTO: l'etichetta diceva una cosa e il tasto ne faceva
      // un'altra, mentre la ricerca per nome viveva sepolta dentro ⌘K. Ora fa
      // ciò che dichiara. `preventDefault` sempre, o si apre la stampa.
      if (isMod && !e.shiftKey && e.key === 'p') {
        e.preventDefault();
        toggleFileSearch('name');
        return;
      }

      // ⇧⌘F — FIND IN THE OPEN PROJECTS (file contents), FIND-02.
      //
      // Withdrawn on 2026-08-06 as a duplicate of ⌘P on ⌘F's letter; it comes
      // back with another meaning: ⌘F and ⇧⌘F are the SAME search at two
      // widths, in here and across the projects, as in VS Code. With the
      // by-name search open it switches to contents without closing (SRC-02).
      if (isMod && e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        toggleFileSearch('content');
        return;
      }

      // ⌘F — FIND HERE: the bar of the focused pane (FIND-02).
      //
      // WHEREVER THE CURSOR IS, the chat composer included: the app's webview
      // has no find of its own to protect on a Mac, and on Windows our
      // preventDefault is exactly what keeps WebView2's find bar closed. The
      // one exception is the Mac's REAL Ctrl: there Ctrl+F is a key (forward
      // one character in a field, in readline, `^F` in less and vim) and stays
      // with the focused surface, in a field or not, as for ⌘G. Where
      // `usesCtrl` is true Ctrl+F is the only way in, and it works everywhere,
      // terminal included.
      //
      // Consumed = stopPropagation as well as preventDefault: this listener
      // runs in the capture phase on `window`, and xterm's textarea never reads
      // `defaultPrevented`, so without the stop Ctrl+F also reached the running
      // program as ^F (0x06).
      //
      // A pane with no finder falls back: the board puts the cursor in its
      // filter, any other opens the project search as before.
      if (isMod && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        if (!e.metaKey && !usesCtrl) return;
        e.preventDefault();
        e.stopPropagation();
        // The project search, already open, keeps its ⌘F (switches mode):
        // the cursor is in ITS field, and a bar opened behind it would be a
        // bar nobody sees.
        if (modalsRef.current.showFileSearch) {
          toggleFileSearch('content');
          return;
        }
        // A modal open (settings, palette): no bar behind it, and (the
        // preventDefault above) no WebView2 find bar over it either.
        if (hasOpenModalSurface()) return;
        const paneId = findPaneOf(e);
        // `window` as the target = the synthetic keydown the shell forwards
        // from a native page: Esc will have to give it the keyboard back
        // (FIND-03).
        if (openFind(paneId, { fromPage: e.target === window })) return;
        if (runFindFallback(paneId)) return;
        toggleFileSearch('content');
        return;
      }

      // ⌘G / ⇧⌘G — next / previous result with the pane's bar open
      // (FIND-01). The Mac's Ctrl does not count, as for ⌘F.
      if (isMod && !e.altKey && (e.key === 'g' || e.key === 'G') && (e.metaKey || usesCtrl)) {
        const paneId = findPaneOf(e);
        if (paneId && isFindOpen(paneId)) {
          e.preventDefault();
          e.stopPropagation();
          void stepFind(paneId, !e.shiftKey);
          return;
        }
      }

      if (isMod && e.key === 'b') {
        e.preventDefault();
        toggleSidebar();
        return;
      }

      // ⌘E — ENLARGE THE CONVERSATION, ⌥⌘E the anchor's cell alone (LAYOUT-34,
      // LAYOUT-40). One command with two scopes, not two commands: the ⌥ is read
      // here and nowhere else, because `charactersIgnoringModifiers` drops it on
      // the way through the native monitor and `e.altKey` is all the renderer
      // gets to tell them apart.
      //
      // MATCHED ON `e.key`, NEVER ON `e.code`, and that is load-bearing. With the
      // focus inside a native browser pane the page owns the keyboard and the
      // real keydown never reaches us: what arrives is the monitor's synthetic
      // one, and it carries `key`, `metaKey`, `ctrlKey`, `shiftKey`, `altKey` and
      // nothing else (lib.rs, `app_chord_dispatch_js`). A `code` test would be
      // dead in exactly the layout this command exists for — a chat and the
      // browser the agent opened beside it (LAYOUT-41).
      //
      // `!e.shiftKey`: ⇧⌘E is nobody's, and keeping it out means the registry's
      // two rows are the only two chords that land here.
      //
      // THE YIELD IS FOR Ctrl+E, not for ⌘E. `isMod` is `metaKey || ctrlKey`, and
      // on Windows ctrl is the only way in — which is wanted, Ctrl+E zooms there
      // exactly as ⌘E does here. But Ctrl+E is also a REAL key in a terminal and
      // in an editor (end of line), and this capture-phase `preventDefault()`
      // would eat it before the surface saw it. So the chord steps aside for
      // those two surfaces on the ctrl path only, the same shape ⌘, already uses
      // after the same defect was reported on Windows.
      if (isMod && !e.shiftKey && (e.key === 'e' || e.key === 'E') && (e.metaKey || !isRawKeySurfaceFocused(e.target))) {
        e.preventDefault();
        const detail: TogglePaneZoomDetail = {
          scope: e.altKey ? 'cell' : 'derived',
          panelId: focusedPanelIdRef.current,
        };
        window.dispatchEvent(new CustomEvent(TOGGLE_PANE_ZOOM_EVENT, { cancelable: true, detail }));
        return;
      }

      // ⌘⌥ + arrows — THE CELL BESIDE (SPLIT-06). Chosen by what is on screen,
      // not by the order of the model: the cell whose centre lies that way. At
      // the edge of the layout the chord passes through untouched. Ctrl+Alt on
      // the ctrl path steps aside for a terminal and an editor, like ⌘E.
      const focusDir = isMod && e.altKey && !e.shiftKey ? arrowDirection(e.key) : null;
      if (focusDir && (e.metaKey || !isRawKeySurfaceFocused(e.target))) {
        const cells = cellBoxesOnScreen();
        const from = focusedPanelIdRef.current;
        const fromId = from && cells.some((c) => c.id === from) ? from : cells[0]?.id;
        const next = fromId ? neighborCell(cells, fromId, focusDir) : null;
        if (next) {
          e.preventDefault();
          setFocusedPanelId(next);
          return;
        }
      }

      // ⌥↑ / ⌥↓: the person's previous and next message in the chat in front of
      // them (CHAT-MYPROMPTS-02). In a field the arrow is the caret's, except in
      // the empty composer, where there is no text to move through.
      if (e.altKey && !isMod && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const el = e.target instanceof HTMLElement ? e.target : null;
        const field = el?.closest('input, textarea, select, [contenteditable="true"], [data-popover]');
        const emptyComposer = field instanceof HTMLTextAreaElement && field.value === '' && !!field.closest('[data-testid="chat-input-area"]');
        if ((!field || emptyComposer) && !hasOpenModalSurface() && stepPrompt(findPaneOf(e), e.key === 'ArrowUp' ? -1 : 1)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      // ⌘J — THE NEXT CHAT WAITING FOR YOU (CHAT-WAIT-03). The chord announces
      // the intent and the sidebar answers: it owns the order, the focused row
      // and the row's click, so ⌘J does exactly what clicking that row does.
      //
      // Matched on `e.key` for the reason ⌘E is: the monitor's synthetic keydown
      // from a focused browser pane carries `key` and the modifiers, no `code`.
      //
      // NO GUARD ON A TEXT FIELD, like ⌘K: the composer is where you start from.
      // You just answered, you press ⌘J. The yield is for Ctrl+J only, the same
      // shape as ⌘E above: on Windows ctrl is the only way in, and Ctrl+J is a
      // real key in a terminal (a newline) and in an editor, so on the ctrl
      // path the chord steps aside for those two surfaces.
      if (isMod && !e.shiftKey && !e.altKey && (e.key === 'j' || e.key === 'J') && (e.metaKey || !isRawKeySurfaceFocused(e.target))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent(NEXT_WAITING_EVENT));
        return;
      }

      // ⇧⌘I — OPEN «TO LOOK AT», the inbox (ATTN-09). Same shape as ⌘J: the
      // chord announces, the inbox's button answers (it owns the panel and
      // gives the focus back to itself on Esc). Ctrl+Shift+I steps aside for a
      // terminal or an editor, where it is a real key.
      if (isMod && e.shiftKey && !e.altKey && (e.key === 'i' || e.key === 'I') && (e.metaKey || !isRawKeySurfaceFocused(e.target))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent(OPEN_INBOX_EVENT));
        return;
      }

      // ⇧⌘T (primary) / ⌘⇧U (legacy alias) → reopen the most recently closed
      // tab. The target is resolved synchronously from the in-memory
      // recently-closed stack (`closedTabs[0]`), so reopen is instant for chats
      // (Warp / VS Code parity — both also bind ⇧⌘T to "reopen closed tab").
      // topics-app's primary surface is the Tauri desktop app, where ⇧⌘T is
      // free: the app window has no browser tabs to "reopen", so there is
      // nothing to contend with. In a plain dev-browser tab the preventDefault
      // below overrides Chrome's reopen-tab while the app is focused, which is
      // the intended in-app behavior. When focus is inside a native browser
      // pane that swallows the renderer keydown, the Tauri NSEvent monitor
      // re-dispatches ⌘T chords here (`is_forwarded_cmd_chord`, generated from
      // shared/shortcuts.ts), so the chord still fires.
      if (
        isMod && e.shiftKey &&
        (e.key === 't' || e.key === 'T' || e.key === 'u' || e.key === 'U')
      ) {
        e.preventDefault();
        // A close still counting down is undone first: its record is not on
        // the stack yet, so popping would reopen an OLDER tab (often a dead
        // terminal, recreated empty) while this one still closes.
        if (cancelLatestPendingClose()) return;
        const last = closedTabsRef.current[0];
        if (last) handleReopenClosedTab(last);
        return;
      }

      // Tauri only: ⌘R / ⌘⇧R reload the app. The native View ▸ Reload menu item
      // exists (lib.rs) but its key equivalent is swallowed by the focused
      // WKWebView before the menu sees it, so the accelerator never fires — we
      // intercept it here in the renderer (which DOES receive the keydown) and
      // reload directly. The web build wants the browser's own reload, so this
      // is gated to Tauri.
      //
      // Su macOS questo ramo NON scatta: il monitor NSEvent di lib.rs vede ⌘R
      // prima della webview e ingoia l'evento (`return nil`), perché deve
      // vincere anche quando il fuoco sta in una pane browser o in un terminale.
      // Resta la strada di Windows/Linux e la rete di sicurezza se quel monitor
      // sparisce — e chiama `reloadAllWindows`, cioè la stessa semantica
      // «riparti tutta» che il nativo applica con `reload_all_ui_windows`.
      //
      // `!e.shiftKey`: ⌘⇧R è "Record voice" — lo dice il pannello delle
      // scorciatoie, lo dice il tooltip del microfono, e ChatInput lo ascolta.
      // Questo ramo lo prendeva prima (capture, su window) e RICARICAVA L'APP:
      // sotto Tauri il dettato da tastiera semplicemente non esisteva, e con
      // esso se ne andava anche il testo non ancora inviato.
      if (isTauri && isMod && !e.shiftKey && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        // TUTTE le finestre: con i gruppi staccati, ricaricarne una sola lascia
        // due versioni dello stesso client sullo stesso pane-store.
        void reloadAllWindows();
        return;
      }

      // Desktop (Tauri): ⌘W closes the focused PANE, not the window.
      // Under Tauri the native menu's close_window accelerator is removed (lib.rs)
      // so this is the sole ⌘W handler; it reaches the focused pane whenever focus
      // is in the main webview (a child browser webview that has focus swallows
      // the keydown — that edge gets a menu accelerator in the browser-pane phase).
      if (isDesktop && isMod && e.key === 'w') {
        e.preventDefault();
        const fp = focusedPanelIdRef.current;
        if (!fp) return;
        // Give nested handlers (e.g. a focused project's GroupLayout)
        // first refusal — they close their inner active sub-tab and
        // mark the event handled. If nobody handles, fall back to
        // closing the App-level panel.
        const evt = new CustomEvent('close-focused-pane', {
          cancelable: true,
          detail: { panelId: fp },
        });
        window.dispatchEvent(evt);
        if (evt.defaultPrevented) return;
        handleClosePanel(fp);
        return;
      }

      // Tab cycling (standard): ⌃Tab → next tab, ⌃⇧Tab → previous, and ⌘⇧Tab
      // → previous (⌘Tab is reserved by macOS for app-switching, so the ⌘ pair
      // only does previous). Cycles the TOP-LEVEL panels relative to the focused
      // one, wrapping. When focus is inside a native browser pane this keydown is
      // swallowed by the OS view — the native key-forwarder (the Tauri NSEvent
      // monitor) re-dispatches it so it still fires.
      if (e.key === 'Tab' && (e.ctrlKey || (e.metaKey && e.shiftKey))) {
        e.preventDefault();
        const panels = openPanelsRef.current;
        if (panels.length >= 2) {
          const cur = focusedPanelIdRef.current;
          const idx = cur ? panels.indexOf(cur) : -1;
          const dir = e.shiftKey ? -1 : 1; // ⇧ → previous, else next
          const base = idx < 0 ? 0 : idx;
          const nextId = panels[(base + dir + panels.length) % panels.length];
          leaveRenameField();
          setFocusedPanelId(nextId);
        }
        return;
      }

      if (isDesktop && isMod && e.key >= '1' && e.key <= '9') {
        const idx = parseInt(e.key) - 1;
        const panels = openPanelsRef.current;
        const projectPanes = projectOpenPanesRef.current;
        const flat = buildGlobalTabList(panels, projectPanes);
        if (idx >= flat.length) return; // let lower handlers see it (no global slot)
        e.preventDefault();
        // capture phase + stopImmediatePropagation suppresses the legacy
        // PaneTabBar local handler (also bound on window in capture phase),
        // so the inner project's Cmd+N never races with the global mapping.
        e.stopImmediatePropagation();
        const target = flat[idx];
        leaveRenameField();
        setFocusedPanelId(target.panelId);
        if (target.innerPaneId) {
          // Hop into the project window's inner pane. ProjectWindow listens
          // for this event and calls its `handleActivatePane` once the
          // panel becomes the focused one.
          const projectPath = getProjectPathFromPaneId(target.panelId);
          window.dispatchEvent(new CustomEvent('global-tab:focus-inner', {
            detail: { projectPath, paneId: target.innerPaneId },
          }));
        }
        return;
      }

      // ⌘, — Settings, as on every macOS app. The command palette announced it
      // next to "Settings" (ActionPill shortcut="⌘,") long before anybody
      // listened for it. Every setting is a level of the user menu now, so the
      // shortcut opens the menu, with its first row focused (USERMENU-06).
      //
      // `isMod` is `metaKey || ctrlKey`, so Ctrl+, lands here too, and on
      // Windows that is the ONLY way in: `metaKey` is always false there. The
      // guard used to yield to any focused text input, which on Windows meant
      // the shortcut was mute exactly where people live, the chat composer
      // (card cb88f460). It now yields only to the surfaces that own the raw
      // combo: an xterm terminal and a CodeMirror editor, where Ctrl+, is a
      // REAL key and this capture-phase `preventDefault()` would eat it before
      // the surface saw it. A textarea does nothing with Ctrl+, so there is
      // nothing to yield to.
      if (isMod && !e.shiftKey && e.key === ',' && (e.metaKey || !isRawKeySurfaceFocused(e.target))) {
        e.preventDefault();
        openUserMenu();
        return;
      }

      if (isMod && (e.key === '?' || e.key === '/')) {
        e.preventDefault();
        setShowShortcuts(prev => !prev);
        return;
      }

      if (e.key === 'Escape') {
        // Esc WITH THE CURSOR IN A FIND BAR closes the bar and nothing else
        // (FIND-03). Before everything else, and above all before the branch
        // that interrupts the turn: this handler is in capture on window, so
        // it runs before any `onKeyDown` of the bar, and without this branch
        // an Esc meant to close the search stopped the agent.
        // `stopPropagation` keeps the other Esc listeners further down out.
        const bar = e.target instanceof Element ? e.target.closest('[data-find-bar]') : null;
        const barPane = bar?.getAttribute('data-find-bar');
        if (barPane) {
          e.preventDefault();
          e.stopPropagation();
          closeFind(barPane, { restoreFocus: true });
          return;
        }
        // A name being edited in place takes its own Escape: this handler runs
        // first, and would stop the turn of the chat behind it.
        if (e.target instanceof Element && e.target.closest('[data-rename-field]')) return;
        const m = modalsRef.current;
        if (m.showFileSearch !== false) { setShowFileSearch(false); e.preventDefault(); return; }
        if (m.showShortcuts) { setShowShortcuts(false); e.preventDefault(); return; }
        if (m.showSearch) { setShowSearch(false); e.preventDefault(); return; }
        // Once on screen it closes by itself: it asks first when something is written.
        if (m.showNewTopic && !hasOpenModalSurface()) { setShowNewTopic(false); e.preventDefault(); return; }

        // I quattro flag sopra sono i modali che QUESTO hook sa chiudere. Ma
        // l'app ne ha molti altri (Impostazioni, roster agenti, editor di
        // profilo, lightbox delle anteprime, …) che si chiudono da sé: con uno
        // di quelli aperto, Escape cadeva qui sotto e ammazzava il turno in
        // streaming DIETRO al modale. Il DOM sa quali modali sono aperti
        // meglio di una lista scritta a mano — vedi lib/modalSurface.
        if (hasOpenModalSurface()) return;

        // Niente da chiudere — come in claude-code, Escape interrompe il turno
        // del pane a fuoco (stile SIGINT: la sessione resta viva). Scatta solo
        // se quel pane sta davvero streammando, quindi un Escape a vuoto resta
        // un no-op.
        //
        // Il paneId NON è la sessionKey: per una chat il pane è il TOPIC
        // (`<uuid>`), la sessione è `topic:<uuid8>`. Usarlo com'era —
        // `focusedPanelId` come chiave — voleva dire cercare una sessione che
        // non esiste: `isSessionStreaming` diceva sempre di no e Escape non
        // interrompeva MAI, in silenzio, tranne nei pane `session-viewer:`.
        const sessionKey = sessionKeyForPaneId(focusedPanelIdRef.current, topicsRef.current);
        if (sessionKey && isSessionStreaming(sessionKey)) {
          e.preventDefault();
          void stopSession(sessionKey);
          return;
        }

        // LAST, and the order is the decision (LAYOUT-35, design D9). Escape
        // closes the zoom only when it had nothing else to do: with a turn
        // streaming it still stops the turn, because enlarging a chat is what
        // you do to WATCH the agent work and taking away the key that stops it
        // would be the opposite of the point. Three other ways out stay, all one
        // click away. Above all of this sits `useModalDialog`, which listens in
        // CAPTURE with its own stack: with the palette or the settings open,
        // Escape closes those and the zoom stays.
        //
        // `exitTop()` and not `exit(surfaceId)`: this hook sits at App level and
        // is handed no surface. The store exposes that getter for exactly this
        // caller, and it closes the most recently opened one, so a zoom inside a
        // nested project does not cancel the one on the outer grid.
        if (paneZoomActions.exitTop()) {
          e.preventDefault();
          return;
        }
      }
    };

    // Capture phase: fires before the per-PaneTabBar Cmd+1-9 handlers, so the
    // global tab list owns the mapping when it has a slot to claim.
    // Companion listeners for the right-⌘ tap: the keyup decides (tap < 400 ms
    // with nothing in between), everything else just disarms.
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'MetaRight') return;
      if (rightCmdTapAt && Date.now() - rightCmdTapAt < 400) {
        window.dispatchEvent(new CustomEvent('task-composer:focus'));
      }
      rightCmdTapAt = 0;
    };

    window.addEventListener('keydown', handler, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('mousedown', disarmRightCmdTap, true);
    window.addEventListener('pointerdown', notePointerPane, true);
    window.addEventListener('wheel', disarmRightCmdTap, true);
    window.addEventListener('blur', disarmRightCmdTap);
    return () => {
      window.removeEventListener('keydown', handler, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('mousedown', disarmRightCmdTap, true);
      window.removeEventListener('pointerdown', notePointerPane, true);
      window.removeEventListener('wheel', disarmRightCmdTap, true);
      window.removeEventListener('blur', disarmRightCmdTap);
    };
  }, [
    handleClosePanel,
    toggleSidebar,
    handleReopenClosedTab,
    setShowSearch,
    setSearchScope,
    setShowNewTopic,
    setShowShortcuts,
    setShowFileSearch,
    setFocusedPanelId,
    isSessionStreaming,
    stopSession,
  ]);

}
