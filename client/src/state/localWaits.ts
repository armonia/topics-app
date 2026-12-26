/**
 * The open waits for a file, a process or a launchd job (`GET /api/local-waits`): a chat passes its session key, the
 * list of open waits passes none.
 */
import { useServerWaits } from './serverWaits';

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

export function localWaitsPath(sessionKey?: string): string {
  return sessionKey === undefined ? '/api/local-waits' : `/api/local-waits?session_key=${encodeURIComponent(sessionKey)}`;
}

const cancelPath = (id: string) => `/api/local-waits/${encodeURIComponent(id)}`;

export function useLocalWaits(sessionKey?: string) {
  return useServerWaits<LocalWaitView>(localWaitsPath(sessionKey), cancelPath, ['local-wait:changed']);
}
