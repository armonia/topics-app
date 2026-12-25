/** The name of a job row and where it opens: the same in «Agents and jobs» and in the «Now» of Agents. */
import type { JobRow } from '../../lib/agentsJobs';
import type { Tr } from '../Automations/automationsUi';

export function jobRowTitle(tr: Tr, row: Pick<JobRow, 'title' | 'repairOf' | 'fallback' | 'project' | 'channel' | 'runner'>): string {
  if (row.title) return row.title;
  if (row.fallback === 'outside' || row.fallback === 'subagent' || row.fallback === 'workflow') {
    const on = row.project ? 'On' : '';
    return tr(`agentsJobs.fallback.${row.fallback}${on}`, { runner: row.runner ?? 'Claude', project: row.project ?? '' });
  }
  if (row.repairOf) return tr('agentsJobs.repair', { name: row.repairOf });
  if (row.fallback === 'jarvis') return tr('agentsJobs.fallback.jarvis', { channel: row.channel ?? '' });
  if (row.fallback === 'workflowAgent') return tr('agentsJobs.fallback.workflowAgent');
  if (row.fallback === 'proxy') return tr('agentsJobs.fallback.proxy');
  return row.project ? tr('agentsJobs.fallback.jobOn', { project: row.project }) : tr('agentsJobs.fallback.job');
}

export function openJobRow(row: JobRow, onNavigate?: () => void): void {
  const t = row.target;
  if (!t) return;
  onNavigate?.();
  if (t.kind === 'topic') {
    window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: t.id, mode: 'permanent', reveal: true } }));
  } else {
    window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: t.id, name: t.name } }));
  }
}
