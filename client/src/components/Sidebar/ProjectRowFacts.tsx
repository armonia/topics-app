import { useProjectQuota } from '../../hooks/useProjectQuota';
import { useT } from '../../hooks/useT';
import { projectRowFacts, projectRowTip } from './projectRowTip';
import type { RowState } from '../../lib/rowState';
import type { ProjectRowSignals } from './useProjectRowState';

/** The quota and the last activity in the project's menu: a short row leaves them to the name, and a finger has no tooltip. */
export function ProjectRowFacts({ projectPath, lastActivity }: { projectPath: string; lastActivity?: number | string | null }) {
  const tr = useT();
  const { quota } = useProjectQuota();
  const facts = projectRowFacts(tr, projectPath, quota, lastActivity);
  if (facts.length === 0) return null;
  return (
    <div data-testid="project-row-facts" className="px-3 py-1.5 text-mini text-app-text-secondary">
      {facts.map((fact) => <p key={fact}>{fact}</p>)}
    </div>
  );
}

/** The project's name on its row. Its tooltip says the folder and what the row gave up to show the name whole. */
export function ProjectRowName({ signals, state, name, lastActivity }: { signals: ProjectRowSignals; state: RowState; name: string; lastActivity?: number | string | null }) {
  const tr = useT();
  const { quota } = useProjectQuota();
  return <span className={`truncate ${state === 'unread' || state === 'needs-you' ? 'font-semibold text-app-text' : ''}`} data-row-name="project" title={projectRowTip(tr, signals.projectPath, quota, lastActivity)}>{name}</span>;
}
