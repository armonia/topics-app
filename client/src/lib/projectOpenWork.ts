/**
 * What is still going on in a project, counted before it is archived: the
 * gesture stops none of it, so the person is told how much there is.
 */
import type { useT } from '../hooks/useT';
import { isInProject } from '../state/projectRoots';
import { boardIdForPath } from './board';
import type { ScheduledJob } from './scheduledJobs';

export interface OpenWork { cards: number; terminals: number; jobs: number }

export function openWorkOfProject(
  projectPath: string,
  sources: {
    cards: readonly { projectId: string; status: string }[];
    terminals: readonly { cwd: string }[];
    jobs: readonly Pick<ScheduledJob, 'projectId' | 'enabled' | 'shadow' | 'action'>[];
  },
): OpenWork {
  const board = boardIdForPath(projectPath);
  const inside = (folder: string | null | undefined) => !!folder && (isInProject(folder, projectPath) || folder.startsWith(`${projectPath}/`));
  return {
    cards: sources.cards.filter((card) => card.projectId === board && card.status !== 'done').length,
    terminals: sources.terminals.filter((terminal) => inside(terminal.cwd)).length,
    jobs: sources.jobs.filter((job) => job.enabled && !job.shadow
      && (job.projectId === board || (job.action.kind === 'command' && inside(job.action.cwd)))).length,
  };
}

/** The sentences of the confirmation; empty when there is nothing to say. */
export function openWorkNotes(tr: ReturnType<typeof useT>, work: OpenWork): string[] {
  const count = (n: number, one: Parameters<typeof tr>[0], many: Parameters<typeof tr>[0]) => (n === 0 ? [] : [n === 1 ? tr(one) : tr(many, { count: n })]);
  return [
    ...count(work.cards, 'sidebar.archiveOpenCards.one', 'sidebar.archiveOpenCards.many'),
    ...count(work.terminals, 'sidebar.archiveOpenTerminals.one', 'sidebar.archiveOpenTerminals.many'),
    ...count(work.jobs, 'sidebar.archiveOpenJobs.one', 'sidebar.archiveOpenJobs.many'),
  ];
}
