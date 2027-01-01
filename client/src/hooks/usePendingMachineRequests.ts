/**
 * How many computers are waiting for an answer from this one, read again when
 * `round` moves and when a request arrives or is answered. No card is raised
 * for them, so whoever leads to the Devices page says the number.
 */
import { useEffect, useState } from 'react';
import { pendingRemoteRequests } from '../lib/remoteNodeRequests';

export function usePendingMachineRequests(round: number): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    const read = () => { void pendingRemoteRequests().then((count) => { if (alive) setN(count); }); };
    read();
    window.addEventListener('topics:auth-pair-requested', read);
    window.addEventListener('topics:auth-pair-resolved', read);
    return () => {
      alive = false;
      window.removeEventListener('topics:auth-pair-requested', read);
      window.removeEventListener('topics:auth-pair-resolved', read);
    };
  }, [round]);
  return n;
}
