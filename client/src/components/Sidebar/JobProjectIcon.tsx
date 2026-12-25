/**
 * The real icon of a job's project, in front of its name (hub-smistamento,
 * HUBBR-13), as the hub's own list drew it.
 *
 * A Topics chat names its project's folder: the icon is Topics' own
 * (`ProjectFavicon`, the same probe as the sidebar). A job the hub sees names
 * its project by the hub's name: the icon is the hub's, read through the
 * bridge (`/api/hub/project-icon?name=`) with the app's own fetch, so it
 * loads on a phone too, once per project (`state/hubIcons`).
 * Without a real icon nothing is drawn: no letters, no generic glyph.
 */
import { ProjectFavicon } from '../Shared/ProjectFavicon';
import { useHubIcon } from '../../state/hubIcons';

function HubIcon({ path, size }: { path: string; size: number }) {
  const src = useHubIcon(path);
  if (!src) return null;
  return <img data-testid="agents-jobs-project-icon" src={src} alt="" width={size} height={size} className="flex-none rounded-[2px] object-contain" />;
}

export function JobProjectIcon({ iconPath, hubIcon, size = 12 }: { iconPath?: string | null; hubIcon?: string | null; size?: number }) {
  if (iconPath) return <ProjectFavicon path={iconPath} size={size} className="flex-none" />;
  if (hubIcon) return <HubIcon path={hubIcon} size={size} />;
  return null;
}
