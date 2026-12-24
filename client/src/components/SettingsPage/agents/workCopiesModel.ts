import type { WorktreePlanEntryPayload } from '../../../../../shared/worktree-plan';

/** The stored text of a list, one entry per line or between commas, as the server reads it. */
export const listOf = (raw: string | null): string[] => (raw ?? '').split(/[\n,]/).map((p) => p.trim()).filter(Boolean);

/** The project that holds the most copies now; null when there is none with a name. */
export function busiestProject(entries: readonly WorktreePlanEntryPayload[]): { name: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const e of entries) if (e.cls === 'tracked' && e.projectName) counts.set(e.projectName, (counts.get(e.projectName) ?? 0) + 1);
  const [top] = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return top ? { name: top[0], count: top[1] } : null;
}

/** Where the bar ends: 100 GB, or far enough to hold both the chosen amount and what is free now, up to what the server accepts. */
export function floorScale(floor: number, free: number | null, most: number): number {
  const reach = Math.max(floor, free ?? 0);
  return reach <= 100 ? 100 : Math.min(most, Math.ceil(reach / 50) * 50);
}
