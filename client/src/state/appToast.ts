/**
 * The app's toasts for who lives above their provider.
 *
 * `App` draws `<ToastProvider>`, so a hook of App itself reads no context and
 * its toasts went nowhere: «the chat did not open» was asked for and never
 * shown. The provider leaves its api here while it is mounted.
 */
import type { ToastApi } from '../components/Shared/Toast';

let mounted: ToastApi | null = null;

export function setAppToast(api: ToastApi | null): void {
  mounted = api;
}

export const appToast: ToastApi = {
  toast: (...a) => mounted?.toast(...a),
  success: (...a) => mounted?.success(...a),
  error: (...a) => mounted?.error(...a),
  info: (...a) => mounted?.info(...a),
  warning: (...a) => mounted?.warning(...a),
  removeToast: (id) => mounted?.removeToast(id),
  registerOutlet: () => mounted?.registerOutlet() ?? (() => {}),
};
