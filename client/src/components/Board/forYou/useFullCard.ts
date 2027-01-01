/**
 * The whole card behind a row of the «Per te» view, read once per version of the card and kept: the next one is asked for while
 * the current one is being read, picture included, so moving on waits for nothing.
 */
import { useEffect, useState } from 'react';
import { getMediaUrl } from '../../../lib/api';
import { boardApi, type BoardTask } from '../../../lib/board';
import { isVideoPath } from '../../../lib/mediaKind';
import { forYouPictures } from './forYouText';

type Full = Awaited<ReturnType<typeof boardApi.get>>;

const KEPT = 30;
const cache = new Map<string, Promise<Full>>();
const read = new Map<string, Full>();
const keyOf = (t: BoardTask) => `${t.id}:${t.updatedAt}`;

function load(task: BoardTask): Promise<Full> {
  const key = keyOf(task);
  let going = cache.get(key);
  if (!going) {
    going = boardApi.get(task.projectId, task.id).then((full) => { read.set(key, full); return full; });
    // A read that failed is asked again the next time.
    going.catch(() => cache.delete(key));
    cache.set(key, going);
    for (const old of [...cache.keys()].slice(0, Math.max(0, cache.size - KEPT))) { cache.delete(old); read.delete(old); }
  }
  return going;
}

export function prefetchCard(task: BoardTask): void {
  void load(task).catch(() => {});
  const picture = forYouPictures(task)[0];
  if (picture && !isVideoPath(picture)) new Image().src = getMediaUrl(picture);
}

export function useFullCard(task: BoardTask): { full: Full | null; failed: boolean } {
  const key = keyOf(task);
  const [got, setGot] = useState<{ key: string; full: Full | null; failed: boolean }>({ key, full: read.get(key) ?? null, failed: false });
  useEffect(() => {
    let alive = true;
    load(task).then(
      (full) => { if (alive) setGot({ key, full, failed: false }); },
      () => { if (alive) setGot({ key, full: null, failed: true }); },
    );
    return () => { alive = false; };
    // The key is the card's version: the rest of the row does not change what is read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return got.key === key && (got.full || got.failed) ? got : { full: read.get(key) ?? null, failed: false };
}
