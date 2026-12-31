import type { ComponentProps } from 'react';
import { hasNoIcon, useProjectIcon } from '../Shared/projectIconStore';
import { useIconTint } from '../../hooks/useIconTint';
import { cachedIconTint } from '../../lib/iconTint';
import { hueOf } from '../../lib/islandTint';
import { ownTint } from '../../lib/ownTint';
import { projectItemKey } from '../../../../shared/sidebar-folders';
import { ProjectShell } from './ProjectShell';

/** A project's box, its ground in the colour of its icon, as its pinned tile. No icon, the colour of its own (ownTint). */
export function TintedProjectShell({ projectPath, ...props }: Omit<ComponentProps<typeof ProjectShell>, 'tint' | 'own'> & { projectPath: string }) {
  const { src } = useProjectIcon(projectPath);
  const icon = useIconTint(src);
  // Until the icon has answered it has no colour: its own, drawn meanwhile, would change under the eyes.
  const known = src ? cachedIconTint(src) !== undefined : hasNoIcon(projectPath);
  // A black or grey icon has no colour to give.
  return <ProjectShell {...props} tint={icon && hueOf(icon) !== null ? icon : null} own={known ? ownTint(projectItemKey(projectPath)) : undefined} />;
}
