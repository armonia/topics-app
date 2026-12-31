/**
 * THE USER MENU'S DATA: the session and the friends, read once
 * per host.
 *
 * Two hosts draw the same block (`Sidebar/UserMenuBody`): the user card at
 * the foot of the desktop column, which also needs these values for the card
 * itself, and the title menu on the phone, which reads them only while it is
 * open. The hook lives apart from the block so the eager card does not pull
 * the menu's body into the first paint.
 */
import { useEffect, useState } from 'react';
import { etichettaIdentita, type LabelIdentity } from '@/components/Sidebar/identityLabel';
import { useIdentityPresence } from './useIdentityPresence';
import { useFriendPresence, type FriendPresence } from './useFriendPresence';
import { getSession, subscribeSession, type SessionState } from '@/lib/auth/session';

/** Everything the identity block draws, read in one place. */
export interface IdentityMenuData {
  session: SessionState;
  who: LabelIdentity;
  friends: FriendPresence;
  /** Friends and people of my organisations here now, each counted once. */
  here: number;
}

export function useIdentityMenuData(): IdentityMenuData {
  const presence = useIdentityPresence();
  const friends = useFriendPresence();
  // `getSession`, not «loading»: the store may already know (last answer kept
  // on this device), and a first frame without the card is the shift the cache
  // exists to remove.
  const [session, setSession] = useState<SessionState>(getSession);
  useEffect(() => subscribeSession(setSession), []);
  return {
    session,
    who: etichettaIdentita(presence.io, session),
    friends,
    here: new Set([...friends.faces.map((f) => f.id), ...presence.matesHere]).size,
  };
}

