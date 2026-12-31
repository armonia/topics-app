/**
 * HOW MANY COMPUTERS ARE WAITING FOR AN ANSWER from this one.
 *
 * The index of the Settings page says it beside «Devices»: a request needs an
 * answer, and nothing else in the app raises it.
 * `0` for a guest: the route is owner-only and a 403 means it is not theirs.
 */
import { delegatedRequests, listLocalDelegatedRequests } from '../components/Settings/delegatedMachineAccess';
import { apiFetch } from './shell/net';

export async function pendingRemoteRequests(): Promise<number> {
  try {
    const r = await apiFetch(...listLocalDelegatedRequests());
    if (!r.ok) return 0;
    return delegatedRequests(await r.json()).filter((q) => q.state === 'pending').length;
  } catch {
    return 0;
  }
}
