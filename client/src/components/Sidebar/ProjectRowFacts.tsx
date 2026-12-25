import { useProjectQuota } from '../../hooks/useProjectQuota';
import { useT } from '../../hooks/useT';
import { projectRowFacts, projectRowTip } from './projectRowTip';

/** The quota and the last activity in the project's menu: a short row leaves them to the name, and a finger has no tooltip. */
export function ProjectRowFacts({ projectPath, lastActivity }: { projectPath: string; lastActivity?: number | string | null }) {
  const tr = useT();
  const { quota } = useProjectQuota();
  const facts = projectRowFacts(tr, projectPath, quota, lastActivity);
  if (facts.length === 0) return null;
  return (
    <div data-testid="project-row-facts" className="border-t border-app-border px-3 py-1.5 text-mini text-app-text-secondary">
      {facts.map((fact) => <p key={fact}>{fact}</p>)}
    </div>
  );
}

/** The project's name on its row. Its tooltip says the folder and what the row gave up to show the name whole. */
export function ProjectRowName({ projectPath, name, lastActivity }: { projectPath: string; name: string; lastActivity?: number | string | null }) {
  const tr = useT();
  const { quota } = useProjectQuota();
  return <span className="truncate" data-row-name="project" title={projectRowTip(tr, projectPath, quota, lastActivity)}>{name}</span>;
}
