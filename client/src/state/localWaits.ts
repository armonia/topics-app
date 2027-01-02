/**
 * The open waits for a file, a process or a launchd job (`GET /api/local-waits`): a chat passes its session key, the
 * list of open waits passes none.
 */
import { useServerWaits } from './serverWaits';
import '../lib/i18n-local-waits-words';

export interface LocalWaitView {
  id: string;
  sessionKey: string;
  kind: 'file' | 'pid' | 'launchd';
  target: string;
  contains: string | null;
  onChange: boolean;
  since: string;
  expiresAt: string;
  lastSeen: string | null;
}

/** The catalogue key of what a wait is for. */
export function localWaitSubject(wait: LocalWaitView): string {
  if (wait.kind !== 'file') return `localWait.${wait.kind}`;
  if (wait.contains !== null) return 'localWait.contains';
  return wait.onChange ? 'localWait.changes' : 'localWait.exists';
}

export function localWaitsPath(sessionKey?: string): string {
  return sessionKey === undefined ? '/api/local-waits' : `/api/local-waits?session_key=${encodeURIComponent(sessionKey)}`;
}

const cancelPath = (id: string) => `/api/local-waits/${encodeURIComponent(id)}`;

export function useLocalWaits(sessionKey?: string) {
  return useServerWaits<LocalWaitView>(localWaitsPath(sessionKey), cancelPath, ['local-wait:changed']);
}
