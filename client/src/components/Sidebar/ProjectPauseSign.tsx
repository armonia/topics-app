import { useT } from '../../hooks/useT';
import { useProjectPause } from '../../hooks/useProjectPause';
import { boardIdForPath } from '../../lib/board';
import { DANGER_TEXT } from '../../lib/popoverStyles';

/** A project stopped by its own limit says so on its row. How much of the limit it has used is in its menu alone. */
export function ProjectPauseSign({ projectPath }: { projectPath: string }) {
  const tr = useT();
  const pause = useProjectPause(boardIdForPath(projectPath));
  if (!pause.paused) return null;
  return (
    <span
      data-testid="project-pause-sign"
      title={tr('projectPause.title.' + (pause.reason === 'hold-until-tomorrow' ? 'hold' : 'limit'))}
      className={`flex-shrink-0 text-mini ${DANGER_TEXT}`}
    >
      {tr('projectPause.meter')}
    </span>
  );
}
