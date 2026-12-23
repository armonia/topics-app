import { useEffect, useState } from 'react';
import { createUnsavedText, type UnsavedText } from '../lib/unsavedText';

/** The unsaved text of one editor. It is let go of when the editor goes. */
export function useUnsavedText(place: string | null = null): UnsavedText {
  const [unsaved] = useState(() => createUnsavedText(place));
  useEffect(() => unsaved.hold(), [unsaved]);
  return unsaved;
}
