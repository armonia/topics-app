import { useEffect, useState } from 'react';
import { startVisibleInterval } from '../../state/documentVisibility';

/** Now, once a minute while the window is seen: «it ends tomorrow» must not be yesterday's. */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => startVisibleInterval(() => setNow(Date.now()), everyMs), [everyMs]);
  return now;
}
