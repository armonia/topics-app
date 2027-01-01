/**
 * The reads and the two gestures of Disk space, shared by the panel and the
 * Settings page: it polls faster while something is being measured.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { diskApi } from '../../lib/apiDisk';
import type { DiskMachines, DiskSpaceState } from '../../../../shared/disk-map';

/** While something is being measured or a node has not answered yet. */
const BUSY_POLL_MS = 3_000;
const IDLE_POLL_MS = 30_000;

export function useDiskSpace(active = true) {
  const [state, setState] = useState<DiskSpaceState | null>(null);
  const [disks, setDisks] = useState<DiskMachines | null>(null);
  const [machine, setMachine] = useState('local');
  const [failed, setFailed] = useState(false);
  const [unread, setUnread] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    await Promise.all([
      diskApi.read().then((next) => { if (alive.current) setState(next); }),
      diskApi.machines().then((next) => { if (alive.current) setDisks(next); }),
    ]).then(() => { if (alive.current) setUnread(false); }, () => { if (alive.current) setUnread(true); });
  }, []);
  /** An action, then what is true after it, whether it went through or not. */
  const act = useCallback(async (run: () => Promise<unknown>) => {
    const done = await run().then(() => true, () => false);
    await load();
    return done;
  }, [load]);
  const clear = useCallback((id: string) => {
    setFailed(false);
    void act(() => diskApi.clear(id)).then((ok) => { if (!ok && alive.current) setFailed(true); });
  }, [act]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const busy = !!state && !!disks && (state.measuring || disks.map.measuring || disks.peers.some((p) => p.state === 'waiting'));
  useEffect(() => { if (active) void load(); }, [active, load]);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => { void load(); }, busy ? BUSY_POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(id);
  }, [active, busy, load]);

  return { state, disks, machine, setMachine, failed, unread, busy, load, act, clear };
}
