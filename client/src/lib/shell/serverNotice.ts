// What the desktop shell has to say about the server it started
// (`desktop-tauri/src-tauri/src/server_supervisor.rs`, commands `server_notice`
// and `server_retry`).
// `busy`: another server still holds the data, so ours cannot start.
// `preparing`: a start is taking long, the data is still being made ready.
// `down`: the server could not be kept running.
// `retry`: the shell has stopped trying and waits for the person.

import type { NoticeTone } from '../../state/notices';
import { shellKind } from './index';
import { tauriInvoke } from './tauri';

const NOTICES = ['busy', 'preparing', 'down'] as const;

export type ServerNotice = (typeof NOTICES)[number];

export interface ServerReport { state: ServerNotice; retry: boolean }

/** How grave each one is. A long start is a wait, not mere news: as news it would sit behind «connection lost». */
export const SERVER_NOTICE_TONES: Record<ServerNotice, NoticeTone> = { busy: 'danger', preparing: 'wait', down: 'danger' };

/** Null for everything else: no news, a shell too old to answer, a browser tab. */
export function parseServerNotice(raw: unknown): ServerReport | null {
  const said = raw && typeof raw === 'object' ? (raw as { state?: unknown; retry?: unknown }) : null;
  const state = NOTICES.find((known) => known === said?.state);
  return state ? { state, retry: said?.retry === true } : null;
}

function shellAnswer(): Promise<unknown> {
  return shellKind === 'tauri' ? tauriInvoke<unknown>('server_notice') : Promise.resolve(null);
}

/** Asks the shell to try the server again, from a fresh count of restarts. */
export async function retryServer(invoke: (cmd: string) => Promise<unknown> = tauriInvoke): Promise<boolean> {
  try {
    return (await invoke('server_retry')) === true;
  } catch {
    return false;
  }
}

/** Asks now and then again: the server can fail hours after the launch. Returns the stopper. */
export function watchServerNotice(
  report: (notice: ServerReport | null) => void,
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
