import { useEffect, useRef, useState } from 'react';
import { tauriInvoke } from '../lib/shell/tauri';
import { createPendingLoginWatch, type PendingLoginWatch } from '../lib/shell/pendingLogin';

/**
 * True while this hidden native browser pane holds a login typed halfway, so
 * the panel can hold it against the browser-pane cap (`usePaneHold`). The
 * decision and its bounds live in `lib/shell/pendingLogin.ts`.
 */
export function useLoginInProgress(contextId: string, ready: boolean, isVisible: boolean): boolean {
  const [held, setHeld] = useState(false);
  const watchRef = useRef<PendingLoginWatch | null>(null);

  useEffect(() => {
    const watch = createPendingLoginWatch({
      evaluate: (js) => tauriInvoke<string>('browser_eval_js', { id: contextId, js }),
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
  }, [contextId]);

  useEffect(() => {
    watchRef.current?.update(ready, isVisible);
  }, [contextId, ready, isVisible]);

  return held;
}
