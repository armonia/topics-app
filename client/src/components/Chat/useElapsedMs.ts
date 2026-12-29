import { useEffect, useState } from 'react';
import { startVisibleInterval } from '../../state/documentVisibility';

/** Milliseconds since `since`, advanced every second while the page is visible; 0 when there is no start. */
export function useElapsedMs(since: number | undefined): number {
  // It lives in state and is advanced by the interval: render stays pure.
  const [ms, setMs] = useState(0);
  useEffect(() => {
    if (since === undefined) return;
    const update = () => setMs(Date.now() - since);
    update();
    return startVisibleInterval(update, 1000);
  }, [since]);
  return ms;
}
