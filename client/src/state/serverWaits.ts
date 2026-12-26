/**
 * A list of waits held by the server, with their withdrawal: the hook behind the waits for a mail and the local
 * waits. It reads again when the server says one changed (`frames`) and every half minute, because an expiry or a
 * failed read may send no frame of its own.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/shell/net';
import { subscribeFrames } from '../lib/wsFrameBus';

const POLL_MS = 30_000;
const SETTLE_MS = 250;

export function useServerWaits<T>(path: string, cancelPath: (id: string) => string, frames: string[]) {
  const [waits, setWaits] = useState<T[]>([]);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  const types = frames.join(' ');

  const read = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const res = await apiFetch(path);
      if (!res.ok) return;
      const body = (await res.json()) as { waits?: T[] };
      if (mine === seq.current) setWaits(Array.isArray(body.waits) ? body.waits : []);
    } catch { /* offline: the next round reads again */ }
  }, [path]);

  useEffect(() => {
    const first = setTimeout(() => { void read(); }, 0);
    const sequence = seq;
    let settle: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      if (settle !== null) return;
      settle = setTimeout(() => { settle = null; void read(); }, SETTLE_MS);
    };
    const drop = subscribeFrames(soon, { types: types.split(' ') });
    const poll = setInterval(() => { void read(); }, POLL_MS);
    return () => { drop(); clearTimeout(first); clearInterval(poll); if (settle !== null) clearTimeout(settle); sequence.current++; };
  }, [read, types]);

  const cancel = useCallback(async (id: string) => {
    setCancelling(id);
    setFailed(false);
    try {
      const res = await apiFetch(cancelPath(id), { method: 'DELETE' });
      if (!res.ok) setFailed(true);
    } catch { setFailed(true); }
    setCancelling(null);
    await read();
  }, [read, cancelPath]);

  return { waits, cancel, cancelling, failed };
}
