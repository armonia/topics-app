import { useCallback, useEffect, useState } from 'react';
import { ApiError, peopleApi, type PersonSummary } from '@/lib/api';
import type { ReadSource } from '@/lib/readState';

export type FollowSide = 'followers' | 'following';

/**
 * Who follows a person, or whom they follow, read when its panel opens.
 *
 * The answer carries the panel it belongs to: between one panel and the next
 * the previous one must not be drawn under the new title. A read that failed is
 * kept as such and not as an empty list, which would say that nobody is there.
 * A 403 is an answer and not a failure: the person does not publish the list.
 */
export function useFollowList(personId: string | null, side: FollowSide | null): { people: PersonSummary[]; hidden: boolean; source: ReadSource } {
  const [round, setRound] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; people: PersonSummary[] | null; hidden: boolean } | null>(null);
  const key = `${personId}:${side}:${round}`;
  useEffect(() => {
    if (!personId || !side) return;
    let canceled = false;
    const request = side === 'followers' ? peopleApi.followers(personId) : peopleApi.following(personId);
    request.then(
      ({ people }) => { if (!canceled) setAnswer({ key, people, hidden: false }); },
      (e: unknown) => {
        const hidden = e instanceof ApiError && e.status === 403;
        if (!canceled) setAnswer({ key, people: hidden ? [] : null, hidden });
      },
    );
    return () => { canceled = true; };
  }, [personId, side, key]);
  const reread = useCallback(() => setRound((n) => n + 1), []);
  const mine = answer?.key === key ? answer : null;
  return { people: mine?.people ?? [], hidden: mine?.hidden ?? false, source: { state: mine === null ? 'reading' : mine.people === null ? 'failed' : 'ok', reread } };
}
