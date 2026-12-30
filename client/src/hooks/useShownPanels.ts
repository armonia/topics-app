import { useState } from 'react';
import { isWindowSpace } from '../lib/windowTabs';
import { spaceWindowId } from '../lib/windowRole';

/**
 * The tabs the window draws. A torn-off window that has given up its last tab is
 * about to close: it keeps showing that tab until it does, never the welcome of an
 * empty app, which flashed under the picture flying away from it (WINDOW-10).
 */
export function useShownPanels(visible: string[]): string[] {
  const [last, setLast] = useState(visible);
  if (visible.length > 0 && visible !== last) setLast(visible);
  return visible.length === 0 && isWindowSpace(spaceWindowId()) ? last : visible;
}
