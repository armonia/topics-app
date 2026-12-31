import { useProjectQuota } from '../../hooks/useProjectQuota';
import { useT } from '../../hooks/useT';
import { projectRowFacts, projectRowTip } from './projectRowTip';
import { useProjectRowState, type ProjectRowSignals } from './useProjectRowState';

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

/** The project's name on its row. Its tooltip says the folder and what the row gave up to show the name whole.
 *  It is as wide at rest as when it is lit (`.row-name-steady`, index.css): the arrow and the board's chip follow it. */
export function ProjectRowName({ signals, name, lastActivity }: { signals: ProjectRowSignals; name: string; lastActivity?: number | string | null }) {
  const tr = useT();
  const { quota } = useProjectQuota();
  const state = useProjectRowState(signals);
  return <span className={`truncate row-name-steady ${state === 'unread' || state === 'needs-you' ? 'font-semibold text-app-text' : ''}`} data-lit-name={name} data-row-name="project" title={projectRowTip(tr, signals.projectPath, quota, lastActivity)}>{name}</span>;
}
