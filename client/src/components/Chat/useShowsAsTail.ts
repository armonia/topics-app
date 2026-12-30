import { useState } from 'react';

/**
 * Is the file shown as a tail? While it is being written, and afterwards for as
 * long as a body that opened by itself stays open: swapping it for the whole
 * file a moment before it closes would make the chat jump twice.
 */
export function useShowsAsTail(isPartial: boolean, preview?: boolean): boolean {
  const [grew, setGrew] = useState(isPartial);
  if (isPartial && !grew) setGrew(true);
  return isPartial || (grew && !!preview);
}
