/** Whether this installation draws «Removed folders», for the search: a result must lead somewhere. */
import { useEffect, useState } from 'react';
import { removedFoldersApi } from '../../../lib/apiRemovedFolders';
import { removedFoldersShown } from './removedFoldersModel';

export function useRemovedFoldersHere(ask: boolean): boolean {
  const [here, setHere] = useState(false);
  useEffect(() => {
    if (!ask) return;
    let live = true;
    // A list that cannot be read is drawn too, with «Retry».
    void removedFoldersApi.list().then(
      (list) => { if (live) setHere(removedFoldersShown(list)); },
      () => { if (live) setHere(true); },
    );
    return () => { live = false; };
  }, [ask]);
  return here;
}
