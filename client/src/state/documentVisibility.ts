type VisibilityListener = () => void;

const listeners = new Set<VisibilityListener>();
let listening = false;

/** Read the document's visibility without depending on a React render. */
export function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || !document.hidden;
}

function notifyVisibilityChange(): void {
  for (const listener of [...listeners]) listener();
}

/** Share one DOM listener among every consumer that needs a visibility edge. */
export function subscribeDocumentVisibility(listener: VisibilityListener): () => void {
  listeners.add(listener);
  if (!listening && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', notifyVisibilityChange);
    listening = true;
  }

  return () => {
    listeners.delete(listener);
    if (listening && listeners.size === 0 && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', notifyVisibilityChange);
      listening = false;
    }
  };
}

/** Fired by the desktop shell when `__topicsWindowUnseen` changes. */
const UNSEEN_EVENT = 'topics:window-unseen';

/**
 * The desktop shell says no pixel of the window can be seen (screen locked,
 * display off, fully covered). Only it can tell: while an agent's page or a chat
 * at work keeps the app awake, WebKit is told to count the window as visible, so
 * `document.hidden` stays false and the whole app would keep painting (IDLE-08).
 */
export function isWindowUnseen(): boolean {
  return (globalThis as { __topicsWindowUnseen?: boolean }).__topicsWindowUnseen === true;
}

/**
 * Can any of the window be seen? For periodic reads, which catch up on return.
 * NOT for what follows the live channel: the window is kept awake for that.
 */
export function isWindowInView(): boolean {
  return isDocumentVisible() && !isWindowUnseen();
}

export function subscribeWindowInView(listener: VisibilityListener): () => void {
  const stop = subscribeDocumentVisibility(listener);
  const target = typeof window === 'undefined' ? undefined : window;
  target?.addEventListener?.(UNSEEN_EVENT, listener);
  return () => {
    stop();
    target?.removeEventListener?.(UNSEEN_EVENT, listener);
  };
}

export interface VisibleIntervalEnv {
  isVisible(): boolean;
  subscribe(listener: VisibilityListener): () => void;
  setInterval(callback: () => void, intervalMs: number): unknown;
  clearInterval(timer: unknown): void;
}

export const DEFAULT_VISIBLE_INTERVAL_ENV: VisibleIntervalEnv = {
  isVisible: isWindowInView,
  subscribe: subscribeWindowInView,
  setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
  clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
};

/** Keep a periodic callback asleep while the window is out of view and refresh as soon as it returns. */
export function startVisibleInterval(
  callback: () => void,
  intervalMs: number,
  env: VisibleIntervalEnv = DEFAULT_VISIBLE_INTERVAL_ENV,
): () => void {
  let timer: unknown | null = null;
  let disposed = false;

  const stop = (): void => {
    if (timer !== null) {
      env.clearInterval(timer);
      timer = null;
    }
  };
  const start = (refresh: boolean): void => {
    if (disposed || !env.isVisible() || timer !== null) return;
    if (refresh) callback();
    timer = env.setInterval(callback, intervalMs);
  };
  const stopListening = env.subscribe(() => {
    if (env.isVisible()) start(true);
    else stop();
  });
  start(false);

  return () => {
    disposed = true;
    stop();
    stopListening();
  };
}
