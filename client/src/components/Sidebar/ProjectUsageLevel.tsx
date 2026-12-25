/**
 * «Consumi e limiti» in the project's menu: one row that opens a level beside
 * it, with everything of the project that is read or set and is not a command.
 * The menu keeps the commands; before 25/12 this whole form lay under them, ran
 * off the bottom of the screen and drew its groups in two widths.
 */
import { Suspense, useState, type ReactNode } from 'react';
import { Gauge } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { boardIdForPath } from '../../lib/board';
import { SessionDefaultsSection } from '../Settings/SessionDefaultsSection';
import { SubmenuItem } from '../Shared/SubmenuItem';
import { ProjectQuotaMenu } from './ProjectQuotaMenu';
import { ProjectRowFacts } from './ProjectRowFacts';

function UsageLevel({ projectPath, lastActivity, hub }: { projectPath: string; lastActivity?: number | string | null; hub: ReactNode }) {
  // Settled as the level opens: heard later, the hub's part would make the panel taller and move it under the
  // pointer, so it is there the next time.
  const [withHub] = useState(!!hub);
  return (
    <div className="flex flex-col divide-y divide-app-border">
      {withHub && hub}
      <ProjectRowFacts projectPath={projectPath} lastActivity={lastActivity} />
      <ProjectQuotaMenu projectPath={projectPath} />
      <div className="px-3 py-1.5"><SessionDefaultsSection projectId={boardIdForPath(projectPath)} /></div>
    </div>
  );
}

export function ProjectUsageLevel(props: { projectPath: string; lastActivity?: number | string | null; hub: ReactNode }) {
  const tr = useT();
  return (
    <SubmenuItem icon={Gauge} label={tr('sidebar.projectUsage')} testId="project-usage" levelRole="dialog" rowClassName="!gap-2">
      <Suspense fallback={null}><UsageLevel {...props} /></Suspense>
    </SubmenuItem>
  );
}
