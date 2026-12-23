import { useEffect, useState, useSyncExternalStore } from 'react';
import { createUnsavedText, type UnsavedText } from '../lib/unsavedText';
import { usePaneHold } from '../state/pane/residency/holds';

/** The unsaved text of one editor. It is let go of when the editor goes, and
 *  while there is some the pane is not unmounted to make room (LEAK-02). */
export function useUnsavedText(place: string | null = null): UnsavedText {
  const [unsaved] = useState(() => createUnsavedText(place));
  useEffect(() => unsaved.hold(), [unsaved]);
  usePaneHold(useSyncExternalStore(unsaved.onPending, unsaved.pending));
  return unsaved;
}
