/**
 * A browser tab that never went anywhere gives its context back: the server's
 * browser, the native view, and the mark that keeps other devices from showing
 * the empty tab again. No closed record: there is nothing to reopen.
 */
import { apiFetch } from './shell/net';
import { isTauri } from './shell';
import { tauriInvoke } from './shell/tauri';
import { addBrowserTombstone, getBrowserContextFromPaneId } from '../state/pane/adapters';
import { clearBrowserSpawner } from '../state/browserSpawner';
import { teardownNativeBrowserPane } from './nativeBrowserTeardown';

export function releaseBlankBrowser(paneId: string): void {
  const contextId = getBrowserContextFromPaneId(paneId);
  if (!contextId) return;
  addBrowserTombstone(contextId);
  apiFetch(`/api/browsers/${encodeURIComponent(contextId)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
  clearBrowserSpawner(contextId);
  if (isTauri) teardownNativeBrowserPane(contextId, tauriInvoke);
}
