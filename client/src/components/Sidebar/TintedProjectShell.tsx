import type { ComponentProps } from 'react';
import { useProjectIcon } from '../Shared/projectIconStore';
import { useIconTint } from '../../hooks/useIconTint';
import { ProjectShell } from './ProjectShell';

/** A project's box, its ground in the colour of its icon, as its pinned tile. No icon, the colour of its own (`own`, ownTint). */
export function TintedProjectShell({ projectPath, ...props }: Omit<ComponentProps<typeof ProjectShell>, 'tint'> & { projectPath: string }) {
  return <ProjectShell {...props} tint={useIconTint(useProjectIcon(projectPath).src)} />;
}
