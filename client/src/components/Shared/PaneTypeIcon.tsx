/** The glyph of a kind of tab, by the name `getPaneConfig` gives it. */
import type { CSSProperties } from 'react';
import {
  Activity, BarChart3, Blocks, BookOpen, Bot, Cpu, FileCode, FolderOpen, FolderTree, Gauge, GitBranch, Globe, Kanban, MessageSquare, Stethoscope, Terminal, UserRound, Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { Pane } from '../../types';
import { getPaneConfig } from '../../state/pane/adapters';

const ICONS: Record<string, LucideIcon> = {
  Activity, BarChart3, Blocks, BookOpen, Bot, Cpu, FileCode, FolderOpen, FolderTree, Gauge, GitBranch, Globe, Kanban, MessageSquare, Stethoscope, Terminal, UserRound, Workflow,
};

export function PaneTypeIcon({ type, size, className, style }: { type: Pane['type']; size: number; className?: string; style?: CSSProperties }) {
  const Icon = ICONS[getPaneConfig(type).icon] ?? MessageSquare;
  return <Icon size={size} className={className} style={style} aria-hidden="true" />;
}
