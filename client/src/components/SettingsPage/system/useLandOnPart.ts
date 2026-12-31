/**
 * The entries of this page are tall blocks: the page centres the one an address
 * leads to, which would hide its title. While it is lit, go to its top instead.
 */
import { useEffect } from 'react';
import { usePageRows } from '../../Shared/rowLook';
import { jumpToPart } from './jumpToPart';

export function useLandOnPart(ids: readonly string[]): void {
  const lit = usePageRows()?.lit ?? null;
  const mine = lit && ids.includes(lit) ? lit : null;
  useEffect(() => {
    if (mine) jumpToPart(mine);
  }, [mine]);
}
