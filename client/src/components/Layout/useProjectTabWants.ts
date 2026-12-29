import { useCallback, useState } from 'react';
import type { ProjectTabWant } from './projectTabFit';

/**
 * What each project tab would add beside its name (LAYOUT-TABS-02).
 *
 * Apart from the bar on purpose: the setter lives as long as the bar does, and a
 * function written inside it keeps everything its render saw, the whole map of
 * the topics included (LEAK-02).
 */
export function useProjectTabWants(): [
  ReadonlyMap<string, readonly ProjectTabWant[]>,
  (paneId: string, list: readonly ProjectTabWant[]) => void,
] {
  const [wants, setWants] = useState<ReadonlyMap<string, readonly ProjectTabWant[]>>(() => new Map());
  const onWant = useCallback((paneId: string, list: readonly ProjectTabWant[]) => {
    setWants((current) => {
      const next = new Map(current);
      if (list.length > 0) next.set(paneId, list);
      else next.delete(paneId);
      return next;
    });
  }, []);
  return [wants, onWant];
}
