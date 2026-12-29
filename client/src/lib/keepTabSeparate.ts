import { tauriInvoke } from './shell/tauri';

/** The pane throws its view away and builds one on the store it has now. */
export const REBUILD_PANE_EVENT = 'browser:rebuild-pane';

/**
 * "Keep this tab separate": the tab leaves the person's shared profile and gets
 * a store of its own, empty, so a second account can sign in there. It stays so
 * across restarts. Nothing is taken from the shared profile.
 *
 * True when the tab moved; false when it was separate already, or where there is
 * no desktop shell to ask.
 *
 * @knipignore called by the tab's menu, which the tab-address work draws
 */
export async function keepTabSeparate(contextId: string, invoke: typeof tauriInvoke = tauriInvoke): Promise<boolean> {
  const moved = await invoke<boolean>('browser_keep_separate', { id: contextId }).catch(() => false);
  if (moved) window.dispatchEvent(new CustomEvent(REBUILD_PANE_EVENT, { detail: { contextId } }));
  return moved;
}
