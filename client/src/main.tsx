import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'

// Phase 30 PANE-01: all pane-state bootstrap (legacy-storage hydration, the four
// persistence transports, and the 500 ms GET fallback) lives inside
// client/src/state/pane/. main.tsx is intentionally a thin shell.
import { bootstrapPaneStore, paneChunksWarm, warmOpenPaneChunksWhenIdle } from './state/pane/bootstrap';
import { awaitWithCap, recordFirstFrameGate, stylesReady, FIRST_FRAME_WARM_CAP_MS, STYLES_CAP_MS } from './lib/firstFrameGate';
import { initWindowPresence } from './state/windowPresence';
import { installNetShim } from './lib/shell/net';
import { installPaneAttachTraceSink } from './lib/paneAttachTrace';
import { startEventTiming } from './lib/eventTiming';
import { startInteractionReport } from './lib/eventTimingReport';
import { startStallReport } from './lib/stallReport';
import { installStorageLedger } from './lib/storageLedger';
import { loadToolWords } from './lib/toolWords';
import { getTabId } from './state/pane/middleware/syncCrossTab';
import { isInternalDrag } from './lib/dndTypes';
import { installPaneDragFlag } from './lib/paneDragFlag';
import { installUserGestureClock } from './lib/userGesture';
import { installHoverQuiet } from './lib/hoverQuiet';
import { installOnScreenKeyboard } from './lib/onScreenKeyboard';
import { browserContextMenuHost, installContextMenuSupport } from './lib/contextMenuOrigin';
import { SessionRoot } from './components/Share/SessionRoot';
import { warmGuestView } from './components/Share/guestViewLazy';
import { getSession } from './lib/auth/session';
import { ErrorBoundary } from './components/Shared/ErrorBoundary';
import { standaloneViewId } from './components/Views/viewRoute';
import { loadScreenMachine } from './lib/loadScreen';
import { askDesktopApp, desktopHandoffPath } from './lib/desktopHandoff';
import { isTauri } from './lib/shell';
import { watchStatusBar } from './lib/statusBarInset';

// Shim di rete: sotto Tauri riscrive le fetch relative verso l'origine del data
// server. Deve girare prima di ogni fetch di bootstrap. Su web non si installa —
// lì l'URL relativo è già quello giusto.
installNetShim();
// The `[pane-attach]` trace goes to the server log too: the desktop console is
// read by nobody after the fact (card c5c1c68f). After the shim, so that under
// Tauri its POST reaches the data server.
installPaneAttachTraceSink(getTabId);
// The slowest interactions of the session and the writes the browser refused
// are read in the perf panel, and the desktop shell sends its interaction
// histogram to the local server log for `check:inp-shell`. Event Timing wakes
// only for slow input and the ledger only on a refused write: a page at rest
// pays nothing for either.
installStorageLedger();
startEventTiming();
startInteractionReport();
startStallReport();

const container = document.getElementById('root')
if (!container) {
  throw new Error('Root element not found')
}
// Before the first frame: the column's header starts where this says.
watchStatusBar();

// Prevent browser default file drop behavior (navigating to file:// URL).
// Individual drop zones (e.g. FileExplorer) call e.preventDefault() themselves and
// handle the files — this global handler is a safety net for drops outside those zones.
//
// Ma SOLO per ciò che arriva da fuori. Sul `dragover`, `preventDefault` non è
// una difesa: è il modo in cui una zona dichiara «qui si può lasciare». Steso
// sul documento diceva di sì da ogni pixel — cursore di spostamento anche sopra
// i posti che il drop rifiutava, e nessun modo per una zona di dire «qui no»,
// perché il suo silenzio veniva coperto un livello più su. Le nostre trascinate
// se le vedono le zone; vedi `isInternalDrag`.
document.addEventListener('dragover', (e) => {
  if (e.dataTransfer && isInternalDrag(e.dataTransfer.types)) return;
  e.preventDefault();
});
// Il `drop` resta coperto senza eccezioni: qui `preventDefault` non promette
// niente a nessuno, toglie solo la navigazione. E per una trascinata nostra non
// arriva nemmeno — il browser emette `drop` solo dove il `dragover` ha detto sì.
document.addEventListener('drop', (e) => e.preventDefault());

// Mentre una TAB è in volo, gli iframe delle pane browser diventano trasparenti
// ai puntatori: senza, l'iframe si mangia il `dragover` e lasciare un browser
// sopra un altro browser non raggruppa niente. Vedi `lib/paneDragFlag`.
installPaneDragFlag();

// The time of the last tap, key or wheel anywhere in Topics: a browser pane
// opened or shown right after one claims its shared page for this device
// (TOPIC-BROWSER-05). Started here because the panes load later than the tap
// that opens the first of them. See `lib/userGesture`.
installUserGestureClock();

// A closed tab takes the hover ground like every tab, except on the row a
// click just closed and while the pointer is outside the window. See
// `lib/hoverQuiet`.
installHoverQuiet();

// How much of the page the on-screen keyboard leaves in view, for every surface
// that reaches the bottom of the screen. Before the first render, so its
// variables are written before any other listener reads a box.
installOnScreenKeyboard();

// Right-click: the element a menu came from (its focus goes back there on
// close) and Shift+F10 / the ContextMenu key opening the same menu. No global
// `contextmenu` suppression: where nobody answers, the system menu stays.
// See `lib/contextMenuOrigin`.
installContextMenuSupport(browserContextMenuHost(window));

// A CHUNK THAT DOES NOT LOAD IS THE BOUNDARY'S BUSINESS, not this file's.
//
// There used to be a "self-heal" here: on `vite:preloadError` (and on the
// matching `error` / `unhandledrejection` texts) the page called
// `location.reload()` once, behind a 15 s sessionStorage guard, to pull a fresh
// index after a rebuild had deleted the old hashes. Two things made it wrong
// once the pane bodies became lazy chunks with their own error boundary:
//
//  - the handler called `e.preventDefault()`, and for Vite's preload helper
//    that means "do not rethrow": the `import()` RESOLVED with `undefined`, the
//    lazy factory read `.DashboardPane` off it, and what reached the pane's
//    boundary was a TypeError about `undefined` instead of the fetch failure.
//    `isChunkLoadError` could not recognise it, so the boundary drew the
//    generic "try again" instead of the stale-bundle screen with its
//    cache-busted reload, and `warm` remembered `undefined` as a module.
//  - the reload itself took every pane down for the failure of one - attached
//    terminals, streaming chats, native browser views - which is exactly what
//    `PaneKeepAlive`'s boundary exists to prevent; and since the chunks of the
//    open panes are asked for BEFORE the first render (`panePreload`), a missing
//    one fired the reload at boot, before anything had been drawn.
//
// The stale-bundle case is handled where the error lands: the boundary
// classifies it (`crash.staleBundle`) and offers `reloadForNewBundle`, and
// `chunkReloadGuard` raises the DevBundleToast from the same three events.
// The user reloads; nothing reloads under the user.

// A standalone view (`/v/<id>`, GENUI-01) is a page of data, not the app: it
// mounts its own small tree and none of the panes, stores or sockets below.
const standaloneView = standaloneViewId(window.location.pathname);
// The load screen of a machine (`/schermo[/<id>]`): its own small tree, like a view page.
const loadScreen = loadScreenMachine(window.location.pathname);
if (standaloneView) {
  void (async () => {
    const { mountViewPage } = await import('./components/Views/mountViewPage');
    mountViewPage(container, standaloneView);
  })();
} else if (loadScreen !== undefined) {
  void (async () => {
    const { mountLoadScreen } = await import('./components/LoadScreen/mountLoadScreen');
    mountLoadScreen(container, loadScreen);
  })();
} else {
  // A link opened from another program on a Mac: the running desktop app takes
  // it and this tab closes; anything else boots here (OSLINK-02).
  const handoff = desktopHandoffPath(window, isTauri);
  if (handoff) {
    void askDesktopApp(handoff).then(async (opened) => {
      if (!opened) return bootApp(container);
      const { mountHandoff } = await import('./components/Handoff/mountHandoff');
      mountHandoff(container, () => bootApp(container));
    });
  } else {
    bootApp(container);
  }
}

function bootApp(container: HTMLElement): void {
  bootstrapPaneStore();
  // Cross-window presence: subscribe the store to the WS frame bus so "open in
  // another window" markers work from the first `presence:windows` snapshot.
  initWindowPresence();

  const root = createRoot(container);
  // The first frame waits for the chunks of the panes on screen, up to a cap: a
  // cached chunk still settles in a later task than React's first render, and
  // rendering before it paints a spinner per tile that the real body replaces a
  // frame later. A complete frame a few dozen milliseconds later is the gesture
  // a reload owes the reader; past the cap the app renders anyway and the
  // suspense boundaries report what is missing. See `lib/firstFrameGate`.
  const gateStartedAt = performance.now();
  // A returning guest mounts the guest screen on the first render (the session
  // store starts from the cached pairing), so its chunk joins the same gate.
  const cachedSession = getSession();
  const guestScreenWarm = cachedSession.status === 'paired' && cachedSession.role === 'guest'
    ? warmGuestView()
    : Promise.resolve();
  void awaitWithCap(Promise.all([paneChunksWarm(), guestScreenWarm, loadToolWords()]), FIRST_FRAME_WARM_CAP_MS).then(async (outcome) => {
    // The gate's own cost, written down where a probe can read it back — it used
    // to be thrown away, and from the outside a change to the warm set was
    // indistinguishable from noise in the rest of the boot. See `firstFrameGate`.
    recordFirstFrameGate(outcome, performance.now() - gateStartedAt);
    // Nothing is measured on a page without its styles.
    await awaitWithCap(stylesReady(), STYLES_CAP_MS);
    // The first frame waited for the panes on screen; the ones a tab switch away
    // are warmed right after, at idle (PERF-02, `paneTypesToWarmWhenIdle`).
    warmOpenPaneChunksWhenIdle();
    root.render(
      <StrictMode>
        {/* THE NET UNDERNEATH, which was not there.
            The sidebar, the status band, the panels, Settings and every pane have
            had one for a long time, each of them added after a real failure. The
            ROOT did not: a throw in the render of `App` - 2,635 lines of hooks,
            all mounted together before the first frame - left an empty page with
            nothing but the theme's background on it. That is not a hypothetical,
            it is written in `App.tsx` next to Settings' own net: "a white screen,
            with not even a way to close it", from a device with no `id`.
            Inside `StrictMode` and OUTSIDE `SessionRoot`, because `SessionRoot`
            is the first thing that talks to the server and a throw of its own is
            exactly what nobody would get to see. */}
        <ErrorBoundary fallbackMessageKey="crash.app">
          {/* Chi entra decide COSA si monta. Un ospite non deve far partire l'app
              sotto una schermata che lo copre: ogni suo pezzo chiederebbe al server
              cose che il gate nega, e il risultato è una pagina di errori. */}
          <SessionRoot>
            <App />
          </SessionRoot>
        </ErrorBoundary>
      </StrictMode>,
    );
  });
}
