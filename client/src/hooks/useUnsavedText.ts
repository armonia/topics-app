import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { createUnsavedText, type UnsavedEntry, type UnsavedText } from '../lib/unsavedText';
import { usePaneHold } from '../state/pane/residency/holds';
import { useRefMirror } from './useRefMirror';

/** The unsaved text of one editor. It is let go of when the editor goes, and
 *  while there is some the pane is not unmounted to make room (LEAK-02). */
export function useUnsavedText(place: string | null = null): UnsavedText {
  const [unsaved] = useState(() => createUnsavedText(place));
  useEffect(() => unsaved.hold(), [unsaved]);
  usePaneHold(useSyncExternalStore(unsaved.onPending, unsaved.pending));
  return unsaved;
}

/** One field, kept as the text of a file is: `restore` gets what another window,
 *  or the last stop, left half written in it, with the text it began from. */
export function useUnsavedField(id: string, restore: (left: Pick<UnsavedEntry, 'text' | 'base'>) => void) {
  const unsaved = useUnsavedText();
  const latest = useRefMirror(restore);
  useEffect(() => {
    let gone = false;
    const bring = async () => {
      if (unsaved.pending()) return;
      const left = await unsaved.takeOver(id, id);
      if (!left) return;
      if (gone) unsaved.letGo(id);
      else latest.current(left);
    };
    void bring();
    const stop = unsaved.onFreed(() => { void bring(); });
    return () => {
      gone = true;
      stop();
      unsaved.letGo(id);
    };
  }, [id, unsaved, latest]);
  return useMemo(() => ({
    typed: (base: string, text: string) => { unsaved.typed(id, id, base, text); },
    settle: () => unsaved.settle(id),
    saving: (text: string, write: () => Promise<boolean>) => unsaved.saving(id, text, write),
  }), [id, unsaved]);
}
