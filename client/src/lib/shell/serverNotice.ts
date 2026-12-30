// What the desktop shell has to say about the server it started
// (`desktop-tauri/src-tauri/src/server_fallback.rs`, command `server_notice`).
// `bun`: the new server failed and the previous one runs in its place.
// `busy`: another server still holds the data, so the new one cannot start.
// `preparing`: a start is taking long, the data is still being made ready.
// `down`: no server could be started.

import type { NoticeTone } from '../../state/notices';
import { shellKind } from './index';
import { tauriInvoke } from './tauri';

const NOTICES = ['bun', 'busy', 'preparing', 'down'] as const;

export type ServerNotice = (typeof NOTICES)[number];

/** How grave each one is. A long start is a wait, not mere news: as news it would sit behind «connection lost». */
export const SERVER_NOTICE_TONES: Record<ServerNotice, NoticeTone> = { bun: 'info', busy: 'danger', preparing: 'wait', down: 'danger' };

/** Null for everything else: no news, a shell too old to answer, a browser tab. */
export function parseServerNotice(raw: unknown): ServerNotice | null {
  const state = raw && typeof raw === 'object' ? (raw as { state?: unknown }).state : null;
  return NOTICES.find((known) => known === state) ?? null;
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
