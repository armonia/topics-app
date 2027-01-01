/**
 * THE ADDRESSES OF THE SETTINGS PAGE, and the two ways to open it.
 *
 * Like System, the page has no pathname of its own: the place lives in the hash
 * (`PREFIX/<section>/<setting>`), so a reload opens on the same setting
 * and a link to one setting can be shared or opened by any door of the app.
 *
 * The doors are in the start of the app, so only what a door needs is here: the
 * settings themselves and the search are in `settingsIndex.ts`, with the page.
 */
import type { SettingsPageId, SettingsSection } from './settingsIndex';

export const PREFIX = '#impostazioni'; // allow-italian: the address approved with the design, the same in both languages

export function settingsHash(section: SettingsPageId, setting?: string | null): string {
  return setting ? `${PREFIX}/${section}/${setting}` : `${PREFIX}/${section}`;
}

/** Opens the page where it was left; the first time on its first section, on the phone on the index. */
export function openSettings(): void {
  window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'settings' } }));
}

/** Opens the page on one section, or on one setting, from anywhere in the app. */
export function openSettingsPlace(section: SettingsSection, setting?: string | null): void {
  const hash = settingsHash(section, setting);
  // The phone's index leaves the address of the page it came from: the same
  // address again fires no `hashchange`, and the press would do nothing.
  if (window.location.hash === hash) window.dispatchEvent(new Event('hashchange'));
  else window.location.hash = hash;
  window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'settings' } }));
}
