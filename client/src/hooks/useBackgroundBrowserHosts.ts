import { useEffect } from 'react';
import type { WSMessage } from '../types';
import { isTauri, isTauriMac } from '../lib/shell';
import { currentWindowLabel, tauriInvoke } from '../lib/shell/tauri';
import { serverWsBase } from '../lib/shell/net';
import { isMainWindow } from '../lib/windowRole';
import { browserClientId } from '../lib/browserClientId';
import { normalizeUrl } from '../lib/browserNavUrl';
import { startNativeExecutorSocket } from './nativeExecutorSocket';
import { BACKGROUND_HOST_PARAM } from '../../../shared/browser-ws-messages';

/**
 * The main Mac window hosts the native page of a card tab no window is showing
 * (`lib/shell/backgroundPaneHost`). Loaded on the first request: most sessions
 * never get one, and this hook sits in the entry chunk.
 */
const loadHosts = async () => {
  const [{ createBackgroundPaneHosts }, { executeNativeBrowserOp }] = await Promise.all([
    import('../lib/shell/backgroundPaneHost'),
    import('../lib/shell/tauriBrowserOps'),
  ]);
  return createBackgroundPaneHosts({
    invoke: tauriInvoke,
    windowLabel: () => currentWindowLabel() ?? 'main',
    startSocket: (contextId, runOp) => startNativeExecutorSocket({
      url: `${serverWsBase()}/ws/browser/${encodeURIComponent(contextId)}?client=${encodeURIComponent(browserClientId())}&${BACKGROUND_HOST_PARAM}=1`,
      runOp,
      onAgentActive: () => {},
    }),
    runOp: (contextId, tool, args, pageUrl) => executeNativeBrowserOp(contextId, tool, args, tauriInvoke, pageUrl),
  });
};

export function useBackgroundBrowserHosts(onWSMessage: (handler: (msg: WSMessage) => void) => () => void): void {
  useEffect(() => {
    if (!isTauri || !isTauriMac || !isMainWindow()) return;
    let hosts: ReturnType<typeof loadHosts> | null = null;
    return onWSMessage((msg) => {
      if (msg.type === 'browser:host-background') {
        const { contextId, url } = msg;
        void (hosts ??= loadHosts()).then((h) => h.host(contextId, normalizeUrl(url))).catch((err: unknown) => {
          console.warn(`[background-browser] ${contextId}:`, err);
        });
      } else if (msg.type === 'browser:close-pane') {
        const { contextId } = msg;
        void hosts?.then((h) => h.release(contextId));
      } else if (msg.type === 'task:deleted') {
        const prefixes = (msg.taskIds?.length ? msg.taskIds : [msg.taskId]).map((id) => `task-${id.slice(0, 8)}-`);
        void hosts?.then((h) => h.releaseWhere((contextId) => prefixes.some((p) => contextId.startsWith(p))));
      }
    });
  }, [onWSMessage]);
}
