/** One source read when the section opens, with its three states and «Retry». */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReadState } from '../../lib/readState';

/** `fn` must be stable (a module function or a memoised one). */
export function useRead<T>(fn: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [state, setState] = useState<ReadState>('reading');
  const alive = useRef(true);
  const reread = useCallback(() => fn().then(
    (next) => { if (alive.current) { setData(next); setState('ok'); } },
    () => { if (alive.current) setState('failed'); },
  ), [fn]);
  useEffect(() => {
    alive.current = true;
    void reread();
    return () => { alive.current = false; };
  }, [reread]);
  return { data, state, reread };
}
