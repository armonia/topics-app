/**
 * What the updater has to say and the one gesture it offers, whoever draws it:
 * the Version level of the menu and the Help section of the Settings page.
 */
import '../../lib/i18n-settings-words';
import { updateTitle, type UpdaterStatus } from '../../lib/updater';

export interface UpdateOffer {
  kind: 'web-ready' | 'web-current' | 'idle' | 'checking' | 'auto' | 'available' | 'current' | 'downloading' | 'ready' | 'error';
  text: { key: string; params?: Record<string, string> } | null;
  action: { run: 'check' | 'download' | 'install' | 'reload'; labelKey: string } | null;
}

const CHECK = { run: 'check', labelKey: 'version.check' } as const;

export function updateOffer({ available, status, swUpdate, autoUpdate }: {
  /** Whether there is a native updater at all (the desktop shell). */
  available: boolean;
  status: UpdaterStatus;
  /** A waiting service worker (web). */
  swUpdate: boolean;
  /** The windows reload by themselves: nothing to ask the person. */
  autoUpdate: boolean;
}): UpdateOffer {
  if (!available) {
    return swUpdate
      ? { kind: 'web-ready', text: null, action: { run: 'reload', labelKey: 'version.swReady' } }
      : { kind: 'web-current', text: { key: 'version.webUpToDate' }, action: null };
  }
  const v = status.version ? ` v${status.version}` : '';
  switch (status.state) {
    case 'checking':
      return { kind: 'checking', text: { key: 'version.checking' }, action: null };
    case 'update-available':
      // In auto mode it says it is coming and asks nothing: a «Download» button
      // beside an update that installs itself suggests nothing happens without it.
      // Otherwise one button: the shell downloads and installs in the same call.
      return autoUpdate
        ? { kind: 'auto', text: { key: 'version.autoArriving', params: { v } }, action: null }
        : { kind: 'available', text: { key: 'version.available', params: { v } }, action: { run: 'download', labelKey: 'update.downloadInstall' } };
    case 'up-to-date':
      // The answer to a check somebody asked for, with the check still at hand.
      return { kind: 'current', text: { key: 'update.title.upToDate' }, action: CHECK };
    case 'downloading':
      return { kind: 'downloading', text: { key: 'version.downloading', params: { pct: status.progress !== undefined ? `${Math.round(status.progress)}%` : '' } }, action: null };
    case 'ready':
      return { kind: 'ready', text: { key: 'version.ready' }, action: { run: 'install', labelKey: 'version.installRestart' } };
    case 'error':
      return { kind: 'error', text: { key: updateTitle({ state: 'error', error: status.error }).key }, action: { run: 'check', labelKey: 'common.retry' } };
    default:
      return { kind: 'idle', text: null, action: CHECK };
  }
}
