/**
 * «Who spent it» as last read, kept locally: the same seed as `dashboardSnapshotCache`.
 *
 * Without it every return to the Dashboard drew a three-line skeleton and then the real rows, at a
 * different height, so the usage box below jumped. The read still leaves at once and overwrites it.
 */
import type { PeopleUsage } from '../../../shared/person-usage';

const KEY = 'people-usage-cache';

export function readPeopleUsageSeed(): PeopleUsage | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? 'null') as PeopleUsage | null;
    return parsed && Array.isArray(parsed.people) ? parsed : null;
  } catch {
    return null;
  }
}

export function writePeopleUsageSeed(data: PeopleUsage): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch {
    /* quota, private mode: the seed is an optimisation, never a requirement */
  }
}
