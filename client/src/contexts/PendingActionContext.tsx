/**
 * PendingActionContext — Things3-style "pending action with countdown".
 *
 * Pattern: instead of committing a soft-destructive action immediately
 * (close tab / archive topic / archive project), we register a *pending*
 * action that materialises as a toast with a checkbox. The user has to
 * tick the checkbox (active confirmation) — that starts a short progress
 * bar (default 3s); when the bar fills, the action commits. The user can
 * cancel anytime before commit (either by un-ticking, by clicking the
 * Cancel button, or by dismissing the toast).
 *
 * Invariants:
 *  - At most one pending action *for the same key* is queued. Re-registering
 *    the same key replaces the prior pending entry (the user re-clicked
 *    "close tab" on a tab that was already pending).
 *  - The bypass-on-direct-confirm path (right-click → "Close now" /
 *    "Archive now") does NOT go through this context — those callsites
 *    invoke the underlying commit fn directly.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useToast } from '../components/Shared/Toast';
import { getProjectPathFromPaneId } from '../state/pane/adapters/paneConfig';

export type PendingActionKind =
  | 'close-tab'
  | 'archive-topic'
  | 'archive-project'
  | 'close-terminal'
  | 'close-browser';

export interface PendingAction {
  /** Stable de-dupe key. Same key replaces any prior pending entry. */
  key: string;
  /** Drives the icon and label phrasing. */
  kind: PendingActionKind;
  /** Short human label, e.g. the tab title or topic name. */
  label: string;
  /** Optional accent color (hex) for the toast icon — propagated from topic. */
  color?: string;
  /** Function that performs the actual mutation when the countdown ends. */
  commit: () => void | Promise<void>;
  /** Optional pre-tick cancel hook (e.g. log analytics). Always called when
   *  the user dismisses without committing. */
  onCancel?: () => void;
}

export interface PendingActionEntry extends PendingAction {
  /** wall-clock ms when registered. Used as a tiebreaker / age in UI. */
  createdAt: number;
  /** wall-clock ms when the user ticked the checkbox; null while pending tick. */
  tickedAt: number | null;
}

interface PendingActionContextValue {
  entries: PendingActionEntry[];
  /** Register a new pending action (or replace one with the same key). */
  enqueue: (action: PendingAction) => void;
  /** User ticked the checkbox — starts the countdown. */
  tick: (key: string) => void;
  /** User un-ticked or clicked Cancel. */
  cancel: (key: string) => void;
  /** Internal: timer fired → commit and pop. */
  __completeForCommit: (key: string) => void;
  /** Configurable countdown duration (ms). Default 3000. */
  countdownMs: number;
}

const Ctx = createContext<PendingActionContextValue | null>(null);

export interface PendingActionProviderProps {
  children: ReactNode;
  /** Countdown duration in ms after the user ticks. Default 3000. */
  countdownMs?: number;
}

export function PendingActionProvider({
  children,
  countdownMs = 3000,
}: PendingActionProviderProps) {
  const [entries, setEntries] = useState<PendingActionEntry[]>([]);
  // Live mirror of `entries`, kept in sync every render. `flushAll` reads this
  // (not the `setEntries` updater) so it can commit synchronously during page
  // unload, when React never processes the queued state update — a functional
  // setState's updater runs during the next render/commit, which never happens
  // on `pagehide`, so relying on it would silently skip every commit.
  const entriesRef = useRef<PendingActionEntry[]>(entries);
  // Mirror in a LAYOUT effect (not during render) to satisfy react-hooks/refs
  // while closing the async gap a passive effect would leave: `flushAll` reads
  // entriesRef.current on `pagehide`, so the mirror must commit synchronously
  // within React's work loop, before the browser can dispatch the unload event.
  useLayoutEffect(() => { entriesRef.current = entries; });
  // Per-key commit timers so cancels are cheap (no need to scan).
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // Surface commit failures. This provider always mounts INSIDE ToastProvider
  // (App.tsx), so useToast() is safe here. Held in a ref so the commit callbacks
  // stay dependency-stable while still reaching the latest toast fn.
  const toast = useToast();
  const toastRef = useRef(toast);
  useLayoutEffect(() => { toastRef.current = toast; });

  const clearTimer = useCallback((key: string) => {
    const t = timers.current.get(key);
    if (t) {
      clearTimeout(t);
      timers.current.delete(key);
    }
  }, []);

  const enqueue = useCallback((action: PendingAction) => {
    clearTimer(action.key);
    setEntries((prev) => {
      const filtered = prev.filter((e) => e.key !== action.key);
      return [
        ...filtered,
        { ...action, createdAt: Date.now(), tickedAt: null },
      ];
    });
  }, [clearTimer]);

  const cancel = useCallback((key: string) => {
    clearTimer(key);
    // Same live-ref lookup as __completeForCommit below: resolving the entry
    // inside the setEntries updater both relied on React's eager evaluation
    // (onCancel silently dropped when the queue wasn't empty) and made the
    // updater impure (StrictMode double-invoke = onCancel fired twice).
    const entry = entriesRef.current.find((e) => e.key === key);
    setEntries((prev) => prev.filter((e) => e.key !== key));
    if (entry?.onCancel) {
      try {
        entry.onCancel();
      } catch {
        /* user-supplied — never throw out */
      }
    }
  }, [clearTimer]);

  const __completeForCommit = useCallback((key: string) => {
    clearTimer(key);
    // Resolve the entry from the live ref, NOT from inside the setEntries
    // updater: React only runs an updater eagerly (synchronously) when the
    // hook's queue is empty. When SEVERAL commit timers fire in the same
    // batch window — "Close Others" queues one pending close per tab, all
    // ticked together — only the FIRST updater ran eagerly; the rest were
    // deferred to the next render, so their `committed` was still undefined
    // at the check below and every close after the first silently no-oped
    // ("Close Others closes only one tab"). Same ref `flushAll` reads.
    const committed = entriesRef.current.find((e) => e.key === key);
    setEntries((prev) => prev.filter((e) => e.key !== key));
    if (committed) {
      // Run async commit outside the render cycle.
      Promise.resolve()
        .then(() => committed!.commit())
        .catch((err) => {
          // Soft-destructive — never crash the app on commit failure, but the
          // user MUST be told: the item ALREADY looks archived/closed (the UI
          // updated optimistically the moment they ticked), so a silent failure
          // leaves the client showing "done" while the server disagrees, with no
          // recovery path. Surface it so they can retry / reload.
          console.warn('[PendingAction] commit failed:', err);
          toastRef.current.error(`Non è stato possibile completare l'azione su «${committed!.label}». Riprova.`);
        });
    }
  }, [clearTimer]);

  // Force-commit every queued action NOW, synchronously. Called on page unload
  // (pagehide/beforeunload) so a reload while a close is still counting down
  // doesn't silently DROP the pending commit — that was the "closed tab
  // reappears after Cmd+R within the 3 s window" bug: the CLOSE_PANE dispatch
  // (which records the tombstone + removes the pane from the persisted
  // snapshot) never ran, so boot reconstructed the pane from the stale
  // snapshot. Running the commits inline lets the pane-store persistLocal
  // `pagehide` flush pick up the removed pane. Commits run SYNCHRONOUSLY here
  // (not via Promise.resolve) because the microtask queue never drains during
  // unload; any async server side-effect the commit kicks off is best-effort.
  const flushAll = useCallback(() => {
    // Snapshot then clear timers so a late setTimeout can't double-fire a
    // commit we're about to run by hand.
    const owned = timers.current;
    for (const t of owned.values()) clearTimeout(t);
    owned.clear();
    // Read the live ref (not a setEntries updater) so commits run synchronously
    // even during unload. Clear the ref immediately so a re-entrant flush (the
    // pagehide + beforeunload pair both fire) is a no-op.
    const pending = entriesRef.current;
    entriesRef.current = [];
    for (const entry of pending) {
      try {
        entry.commit();
      } catch (err) {
        console.warn('[PendingAction] flush commit failed:', err);
      }
    }
    // Best-effort state clear for the (rare) case the page survives the flush
    // — a cancelled unload. Safe to skip if React never re-renders.
    setEntries([]);
  }, []);

  const tick = useCallback((key: string) => {
    setEntries((prev) =>
      prev.map((e) => (e.key === key ? { ...e, tickedAt: Date.now() } : e)),
    );
    // Schedule the commit. Using a stable per-key timer so a re-tick after a
    // cancel just reschedules cleanly.
    clearTimer(key);
    const t = setTimeout(() => {
      __completeForCommit(key);
    }, countdownMs);
    timers.current.set(key, t);
  }, [clearTimer, __completeForCommit, countdownMs]);

  // Cleanup all timers on unmount (and only on unmount — avoid React 18
  // strict-mode double-invoke wiping live timers, which would silently
  // un-schedule an in-flight commit).
  useEffect(() => {
    const owned = timers.current;
    return () => {
      for (const t of owned.values()) clearTimeout(t);
      owned.clear();
    };
  }, []);

  // Wire the module-singleton imperative API to this provider's dispatchers.
  // Last-mount-wins (only one provider expected, but if multiple are nested
  // for some reason the innermost should be authoritative for the whole tree).
  useEffect(() => {
    // The newest queued action whose key starts with `prefix`, cancelled: ⇧⌘T
    // during a close countdown means «keep this tab», not «reopen an older one».
    const cancelLatest = (prefix: string): boolean => {
      let latest: PendingActionEntry | null = null;
      for (const e of entriesRef.current) {
        if (e.key.startsWith(prefix) && (!latest || e.createdAt >= latest.createdAt)) latest = e;
      }
      if (!latest) return false;
      cancel(latest.key);
      return true;
    };
    apiSingleton = { enqueue, cancel, tick, flushAll, cancelLatest, has: (key) => entriesRef.current.some((e) => e.key === key) };
    return () => {
      if (apiSingleton && apiSingleton.enqueue === enqueue) apiSingleton = null;
    };
  }, [enqueue, cancel, tick, flushAll]);

  const value = useMemo<PendingActionContextValue>(
    () => ({ entries, enqueue, tick, cancel, __completeForCommit, countdownMs }),
    [entries, enqueue, tick, cancel, __completeForCommit, countdownMs],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components -- idiomatic Provider+hook colocation; the consumer hook belongs with its context
export function usePendingActions(): PendingActionContextValue {
  const ctx = useContext(Ctx);
  if (!ctx) {
    throw new Error(
      'usePendingActions must be used inside <PendingActionProvider>',
    );
  }
  return ctx;
}

/** Returns the live status of a pending action by key, or null if no entry
 *  is queued. UI components use this to render an inline check + countdown
 *  ring in place of the original X / archive icon. The callsite typically:
 *    - clicks the icon → calls enqueueAndTick on App-level (status appears)
 *    - re-clicks the icon → calls `cancel()` returned here (status clears)
 *  The `tickedAt` timestamp lets the renderer animate a progress ring with
 *  CSS transitions (e.g. stroke-dashoffset over `countdownMs`). */
export interface PendingActionStatus {
  entry: PendingActionEntry;
  countdownMs: number;
  cancel: () => void;
}

// eslint-disable-next-line react-refresh/only-export-components -- idiomatic Provider+hook colocation; the consumer hook belongs with its context
export function usePendingActionStatus(key: string | null | undefined): PendingActionStatus | null {
  const { entries, cancel, countdownMs } = usePendingActions();
  if (!key) return null;
  const entry = entries.find((e) => e.key === key);
  if (!entry) return null;
  return { entry, countdownMs, cancel: () => cancel(key) };
}

/** The first of `candidates` with a queued entry, as a status; null when none is. */
function firstPendingStatus(
  { entries, cancel, countdownMs }: PendingActionContextValue,
  candidates: string[],
): PendingActionStatus | null {
  for (const key of candidates) {
    const entry = entries.find((e) => e.key === key);
    if (entry) return { entry, countdownMs, cancel: () => cancel(key) };
  }
  return null;
}

// ─── Sidebar ↔ Topbar synchronization helpers ─────────────────────────────
//
// The Things3-pattern enqueues a pending action under a kind-specific key
// (`archive-topic:`, `close-terminal:`, `close-browser:`, `close-tab:`).
// The SAME underlying entity can be targeted from two places:
//
//   - Topic close: sidebar TopicItem registers `archive-topic:<id>` /
//                  topbar PaneTabBar registers `close-tab:chat:<id>`
//   - Terminal:    sidebar terminal row registers `close-terminal:<id>` /
//                  topbar PaneTabBar registers `close-tab:terminal:<id>`
//   - Browser:     sidebar browser row registers `close-browser:<id>` /
//                  topbar PaneTabBar registers `close-tab:browser:<id>`
//
// Without the helpers below, a countdown started in one surface is
// invisible in the other — the user gets inconsistent visual feedback.
// Each helper returns the first matching pending entry across the
// surface-specific key set, so BOTH surfaces show the same countdown
// regardless of where it was triggered.

/**
 * Returns the pending countdown affecting this topic, whether triggered
 * from the sidebar archive icon or the topbar close-tab. The sidebar
 * TopicItem uses this so a topbar-initiated close also shows the row
 * progress overlay.
 */
// eslint-disable-next-line react-refresh/only-export-components -- idiomatic Provider+hook colocation; the consumer hook belongs with its context
export function useTopicPendingStatus(
  topicId: string,
  options: { isArchived?: boolean } = {},
): PendingActionStatus | null {
  const pending = usePendingActions();
  const candidates: string[] = [];
  // Sidebar archive comes first — it's the more user-deliberate action
  // and carries the topic-level intent (close-tab only kills the open
  // pane, archive removes the topic from the listing).
  if (!options.isArchived) candidates.push(`archive-topic:${topicId}`);
  // A top-level chat tab closes under its bare id, one inside a project
  // window under `chat:<id>`.
  candidates.push(`close-tab:${topicId}`, `close-tab:chat:${topicId}`);
  return firstPendingStatus(pending, candidates);
}

/**
 * Returns the pending countdown affecting this terminal session, whether
 * triggered from the sidebar terminal row or the topbar tab close.
 */
// eslint-disable-next-line react-refresh/only-export-components -- idiomatic Provider+hook colocation; the consumer hook belongs with its context
export function useTerminalPendingStatus(sessionId: string): PendingActionStatus | null {
  const pending = usePendingActions();
  const candidates = [
    `close-terminal:${sessionId}`,
    `close-tab:terminal:${sessionId}`,
  ];
  return firstPendingStatus(pending, candidates);
}

/**
 * Returns the pending countdown affecting this browser context, whether
 * triggered from the sidebar browser row or the topbar tab close.
 */
// eslint-disable-next-line react-refresh/only-export-components -- idiomatic Provider+hook colocation; the consumer hook belongs with its context
export function useBrowserPendingStatus(contextId: string): PendingActionStatus | null {
  const pending = usePendingActions();
  const candidates = [
    `close-browser:${contextId}`,
    `close-tab:browser:${contextId}`,
  ];
  return firstPendingStatus(pending, candidates);
}

/**
 * Returns the pending countdown affecting this pane. Used by the topbar
 * PaneTabBar. For chat/terminal/browser panes, also checks the sidebar-
 * side key so the topbar tab shows the same countdown when the close was
 * triggered from the sidebar.
 *
 * Pane id format (from `client/src/state/pane/adapters/paneConfig.ts`):
 *   - `chat:<topicId>`
 *   - `terminal:<sessionId>`
 *   - `browser:<contextId>`
 *   - `project:<encodedPath>`, `session-viewer:<sessionKey>`, etc.
 */
// eslint-disable-next-line react-refresh/only-export-components -- idiomatic Provider+hook colocation; the consumer hook belongs with its context
export function usePanePendingStatus(paneId: string | null | undefined): PendingActionStatus | null {
  const pending = usePendingActions();
  if (!paneId) return null;
  const candidates: string[] = [`close-tab:${paneId}`];
  const projectPath = getProjectPathFromPaneId(paneId);
  if (paneId.startsWith('chat:')) {
    candidates.push(`archive-topic:${paneId.slice('chat:'.length)}`);
  } else if (!paneId.includes(':')) {
    // A chat of the main window lives under its bare topic id.
    candidates.push(`archive-topic:${paneId}`);
  } else if (projectPath) {
    // A project archived from its row counts down on its tab too.
    candidates.push(`archive-project:${projectPath}`);
  } else if (paneId.startsWith('terminal:')) {
    candidates.push(`close-terminal:${paneId.slice('terminal:'.length)}`);
  } else if (paneId.startsWith('browser:')) {
    candidates.push(`close-browser:${paneId.slice('browser:'.length)}`);
  }
  return firstPendingStatus(pending, candidates);
}

// ─── Module-singleton imperative API ──────────────────────────────────────
//
// Mirror of the UndoContext pattern: exposes `enqueuePendingAction()` etc. as
// plain function calls so non-React-tree callers (custom hooks composed
// outside the provider, module-level utilities, keyboard handlers) can
// register pending actions without lifting their entire call chain into a
// React component. The provider wires its dispatchers into this singleton
// on mount and unwires on unmount — calls before the provider mounts are
// silent no-ops with a console warn so the bug is visible without crashing.

interface PendingActionApi {
  enqueue: (action: PendingAction) => void;
  cancel: (key: string) => void;
  tick: (key: string) => void;
  flushAll: () => void;
  cancelLatest: (prefix: string) => boolean;
  has: (key: string) => boolean;
}

let apiSingleton: PendingActionApi | null = null;

function withApi<K extends keyof PendingActionApi>(
  fnName: K,
): PendingActionApi[K] {
  return ((...args: Parameters<PendingActionApi[K]>) => {
    if (!apiSingleton) {
      console.warn(
        `[PendingAction] ${fnName} called before <PendingActionProvider> mounted; ignoring.`,
      );
      return;
    }
    // @ts-expect-error tuple spread on union — runtime is correct.
    return apiSingleton[fnName](...args);
  }) as PendingActionApi[K];
}

/** Imperative: register a pending action. Mirrors `enqueue` from the hook. */
// eslint-disable-next-line react-refresh/only-export-components -- imperative API bound to the module-private singleton wired by the Provider above; cannot live in a separate file
export const enqueuePendingAction = withApi('enqueue');
/** Imperative: programmatically tick (rarely needed; usually the user does it). */
// eslint-disable-next-line react-refresh/only-export-components -- imperative API bound to the module-private singleton wired by the Provider above; cannot live in a separate file
export const tickPendingAction = withApi('tick');
/** Imperative: drop a queued action WITHOUT running its commit. Needed by
 *  flows that bypass the countdown (e.g. "Close now"), which must defuse the
 *  pending commit or it double-fires at T+3s with a stale closure. */
// eslint-disable-next-line react-refresh/only-export-components -- imperative API bound to the module-private singleton wired by the Provider above; cannot live in a separate file
export const cancelPendingAction = withApi('cancel');
/** Imperative: synchronously commit ALL queued actions. Used on page unload so
 *  a reload mid-countdown persists the pending closes instead of dropping them
 *  (which resurrected the just-closed tab on boot). */
// eslint-disable-next-line react-refresh/only-export-components -- imperative API bound to the module-private singleton wired by the Provider above; cannot live in a separate file
export const flushPendingActions = withApi('flushAll');
/** Imperative: is a tab counting down to its close? */
// eslint-disable-next-line react-refresh/only-export-components -- imperative API bound to the module-private singleton wired by the Provider above; cannot live in a separate file
export const isPaneClosing = (paneId: string): boolean => apiSingleton?.has(`close-tab:${paneId}`) === true;
/** Imperative: cancel the newest tab close still counting down, if any. True
 *  when one was cancelled (the tab stays where it was). */
// eslint-disable-next-line react-refresh/only-export-components -- imperative API bound to the module-private singleton wired by the Provider above; cannot live in a separate file
export function cancelLatestPendingClose(): boolean {
  return withApi('cancelLatest')('close-tab:') === true;
}
