import { useEffect, useRef, useState } from 'react';
import { tauriInvoke } from '../lib/shell/tauri';
import { createPendingLoginWatch, type PendingLoginWatch } from '../lib/shell/pendingLogin';

/** Runs `js` in the native browser pane `contextId` and resolves with its string. */
export type PageQuery = (contextId: string, js: string) => Promise<string>;

const askNativePane: PageQuery = (id, js) => tauriInvoke<string>('browser_eval_js', { id, js });

/**
 * True while this hidden native browser pane holds a login typed halfway, so
 * the panel can hold it against the browser-pane cap (`usePaneHold`). The
 * decision and its bounds live in `lib/shell/pendingLogin.ts`.
 */
export function useLoginInProgress(
  contextId: string,
  ready: boolean,
  isVisible: boolean,
  evaluate: PageQuery = askNativePane,
): boolean {
  const [held, setHeld] = useState(false);
  const watchRef = useRef<PendingLoginWatch | null>(null);

  useEffect(() => {
    const watch = createPendingLoginWatch({
      evaluate: (js) => evaluate(contextId, js),
      onChange: setHeld,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    });
    watchRef.current = watch;
    return () => {
      watch.dispose();
      watchRef.current = null;
      setHeld(false);
    };
    // `evaluate` is a module constant in the app; a test passes a stable one.
  }, [contextId, evaluate]);

  useEffect(() => {
    watchRef.current?.update(ready, isVisible);
  }, [contextId, ready, isVisible]);

  return held;
}
