/** Which rows of the shortcut registry mean something on the system in front of you. */
import type { Shortcut } from '../../../shared/shortcuts';
import { isDesktop } from './shell';
import { usesCtrl } from './shortcutLabel';

export function shortcutShownHere(s: Shortcut): boolean {
  // `desktopOnly`: the chord exists only in the desktop shell. `macOnly`: its
  // mechanism exists only on macOS, elsewhere the row would be listed and dead.
  return (!s.desktopOnly || isDesktop) && (!s.macOnly || !usesCtrl);
}
