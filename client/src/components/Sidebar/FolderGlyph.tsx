/** A folder's own sign, wherever a folder is drawn: the picked drawing in its colour, a project's real icon, or the plain folder. */
import {
  Archive, BookOpen, Box, Briefcase, Camera, ChartColumn, Code, FlaskConical, Folder, Gamepad2, Globe, GraduationCap, Heart, House,
  MessageSquare, Music, Palette, Plane, Rocket, Star, Store, UserRound, Wallet, Wrench, Zap, type LucideIcon,
} from 'lucide-react';
import { ProjectFavicon } from '../Shared/ProjectFavicon';
import { useProjectIcon } from '../Shared/projectIconStore';
import { useSidebarFolders } from '../../lib/sidebarFoldersStore';
import { useProjectPaths } from '../../state/archivedProjects';
import { readFolderIcon, type FolderGlyphName } from '../../lib/folderIcon';

const DRAWINGS: Record<FolderGlyphName, LucideIcon> = {
  briefcase: Briefcase, box: Box, school: GraduationCap, shop: Store, wallet: Wallet, chart: ChartColumn,
  user: UserRound, home: House, heart: Heart, star: Star, chat: MessageSquare, globe: Globe,
  flask: FlaskConical, zap: Zap, rocket: Rocket, code: Code, wrench: Wrench, archive: Archive,
  palette: Palette, camera: Camera, music: Music, gamepad: Gamepad2, book: BookOpen, plane: Plane,
};

interface Look { icon: string | null; color: string | null }

export function FolderGlyph({ icon, color, size }: Look & { size: number }) {
  const look = readFolderIcon(icon, useProjectPaths());
  if (look.kind === 'text') return <span className="leading-none">{look.text}</span>;
  if (look.kind === 'project') return <ProjectSign path={look.path} color={color} size={size} />;
  if (look.kind === 'folder') return <PlainFolder color={color} size={size} />;
  const Drawing = DRAWINGS[look.name];
  return <Drawing size={size} className="shrink-0 text-app-text-secondary" style={color ? { color } : undefined} aria-hidden="true" />;
}

/** The project's icon can go away with its file: the folder is still a folder. */
function ProjectSign({ path, color, size }: { path: string; color: string | null; size: number }) {
  return useProjectIcon(path).status === 'none' ? <PlainFolder color={color} size={size} /> : <ProjectFavicon path={path} size={size} />;
}

function PlainFolder({ color, size }: { color: string | null; size: number }) {
  return <Folder size={size} className="shrink-0 text-app-text-secondary" style={color ? { color, fill: `${color}33` } : undefined} aria-hidden="true" />;
}

/** The same sign for who only has the folder's id: a pinned tile. */
export function FolderGlyphOf({ id, size }: { id: string; size: number }) {
  const folder = useSidebarFolders().folders.find((f) => f.id === id);
  return <FolderGlyph icon={folder?.icon ?? null} color={folder?.color ?? null} size={size} />;
}
