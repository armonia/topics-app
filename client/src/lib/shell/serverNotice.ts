// What the desktop shell has to say about the server it started
// (`desktop-tauri/src-tauri/src/server_fallback.rs`, command `server_notice`).
// `bun`: the new server failed and the previous one runs in its place.
// `busy`: another server still holds the data, so the new one cannot start.

import { shellKind } from './index';
import { tauriInvoke } from './tauri';

export type ServerNotice = 'bun' | 'busy';

/** Null for everything else: no news, a shell too old to answer, a browser tab. */
export function parseServerNotice(raw: unknown): ServerNotice | null {
  const state = raw && typeof raw === 'object' ? (raw as { state?: unknown }).state : null;
  return state === 'bun' || state === 'busy' ? state : null;
}

function shellAnswer(): Promise<unknown> {
  return shellKind === 'tauri' ? tauriInvoke<unknown>('server_notice') : Promise.resolve(null);
}

/** Asks now and then again: the server can fail hours after the launch. Returns the stopper. */
export function watchServerNotice(
  report: (notice: ServerNotice | null) => void,
  intervalMs = 5000,
  ask: () => Promise<unknown> = shellAnswer,
): () => void {
  let alive = true;
  const round = () => {
    void ask()
      .catch(() => null)
      .then((raw) => {
        if (alive) report(parseServerNotice(raw));
      });
  };
  round();
  const timer = setInterval(round, intervalMs);
  return () => {
    alive = false;
    clearInterval(timer);
  };
}
