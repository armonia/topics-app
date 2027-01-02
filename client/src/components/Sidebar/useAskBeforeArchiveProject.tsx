/**
 * «Archive project» asks first when the project still has open cards, terminals
 * or scheduled jobs, saying how many (PROJECT-16). Restoring asks nothing.
 */
import { useCallback } from 'react';
import { useConfirm } from '../../hooks/confirmContext';
import { useT } from '../../hooks/useT';
import { getBoardTasks } from '../../lib/boardTasksStore';
import { openWorkNotes, openWorkOfProject } from '../../lib/projectOpenWork';
import { scheduledJobsApi } from '../../lib/scheduledJobs';
import { getProjectLabel } from '../../lib/projectLabel';

type Archive = (projectPath: string, archive: boolean) => Promise<boolean>;

export function useAskBeforeArchiveProject(
  onArchiveProject: Archive | undefined,
  terminals: readonly { cwd: string }[],
): Archive | undefined {
  const tr = useT();
  const confirm = useConfirm();
  const asked = useCallback<Archive>(async (projectPath, archive) => {
    if (!onArchiveProject) return false;
    if (archive) {
      // A server that cannot list its jobs also cannot run them: nothing to warn about.
      const jobs = await scheduledJobsApi.listIfChanged(null).then((r) => r?.data.jobs ?? [], () => []);
      const notes = openWorkNotes(tr, openWorkOfProject(projectPath, { cards: getBoardTasks(), terminals, jobs }));
      const agreed = notes.length === 0 || await confirm({
        title: tr('sidebar.archiveProjectAsk', { name: getProjectLabel(projectPath) }),
        body: (
          <div data-testid="archive-project-open-work" className="space-y-1">
            {notes.map((note) => <p key={note}>{note}</p>)}
            <p>{tr('sidebar.archiveOpenKept')}</p>
          </div>
        ),
        confirmLabel: tr('sidebar.archiveProject'),
        tone: 'default',
        irreversible: false,
      });
      if (!agreed) return false;
    }
    return onArchiveProject(projectPath, archive);
  }, [onArchiveProject, terminals, confirm, tr]);
  return onArchiveProject ? asked : undefined;
}
