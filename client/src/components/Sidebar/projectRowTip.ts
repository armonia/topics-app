import type { ProjectQuotaResponse } from '../../../../shared/usage-shapes';
import { boardIdForPath } from '../../lib/board';
import { formatPoints } from '../../lib/projectQuotaMeter';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** The project's quota in words, or null when there is nothing to say (the same cases as `ProjectQuotaMeter`). */
function quotaWords(tr: Translate, projectPath: string, quota: ProjectQuotaResponse | null | undefined): string | null {
  const id = boardIdForPath(projectPath);
  const row = quota?.projects.find((p) => p.projectId === id);
  if (!row || row.points24h === null) return null;
  if (row.limit === null) return row.points24h > 0 ? tr('projectQuota.meterNoLimit', { points: formatPoints(row.points24h) }) : null;
  const measured = row.measured24h ?? row.points24h;
  const used = row.limit > 0 ? Math.round((measured / row.limit) * 100) : 0;
  return tr('projectQuota.meterShare', { used, points: formatPoints(measured), limit: formatPoints(row.limit) });
}

/** What the row may have given up for the name: the quota and the last activity, as sentences. */
export function projectRowFacts(tr: Translate, projectPath: string, quota: ProjectQuotaResponse | null | undefined, lastActivity: number | string | null | undefined): string[] {
  const at = typeof lastActivity === 'string' ? Date.parse(lastActivity) : lastActivity;
  const time = typeof at === 'number' && Number.isFinite(at) && at > 0 ? tr('sidebar.projectLastActivity', { when: new Date(at).toLocaleString() }) : null;
  return [quotaWords(tr, projectPath, quota), time].filter((x): x is string => x !== null);
}

/** The tooltip of a project's name: its folder, then those facts. */
export function projectRowTip(tr: Translate, projectPath: string, quota: ProjectQuotaResponse | null | undefined, lastActivity: number | string | null | undefined): string {
  return [projectPath, ...projectRowFacts(tr, projectPath, quota, lastActivity)].join('\n');
}
