// Relative imports, not `@/`: `bun test` does not resolve the alias, and
// `EntryIncognito.test.ts` mounts this component.
import { Eye, EyeOff } from 'lucide-react';
import { projectsApi } from '../../lib/api';
import { POPOVER_ITEM } from '../../lib/popoverStyles';
import { useT } from '../../hooks/useT';
import { useToast } from '../Shared/Toast';
import type { Project } from '../../types';

// ── «Incognito» on the project ────────────────────────────────────────────────
/**
 * The only human lever of migration 092: a project belongs to the organisation
 * unless somebody says no.
 *
 * It takes the project's row from `ProjectFamilyMenu`, which reads it when the
 * menu opens: the sidebar knows projects by PATH, not as rows. Drawn only once
 * the row is known: on a guessed state it would offer «Make incognito» on a
 * project that already is.
 *
 * A failed toggle says so in a toast: the menu closes on click, and a swallowed
 * error left the project visible to the group while the person believed it
 * hidden.
 */
export function EntryIncognito({ project, onDone }: { project: Pick<Project, 'id' | 'incognito'>; onDone: () => void }) {
  const t = useT();
  const toast = useToast();

  return (
    <button
      onClick={() => {
        projectsApi.update(project.id, { incognito: !project.incognito }).catch(() => {
          toast.error(t(project.incognito ? 'sidebar.incognito.showFailed' : 'sidebar.incognito.hideFailed'));
        });
        onDone();
      }}
      className={POPOVER_ITEM}
    >
      {project.incognito ? <Eye size={14} /> : <EyeOff size={14} />}
      <span>{t(project.incognito ? 'sidebar.incognito.show' : 'sidebar.incognito.hide')}</span>
    </button>
  );
}
