import { Bot, File, Folder, FolderOpen, Hash, MessageSquare, SquareKanban, SquareTerminal, type LucideIcon } from 'lucide-react';
import type { MentionKind } from '../../../shared/mention';

/** One icon per kind of thing, the same in the menu and on the label. */
export const MENTION_ICON: Record<MentionKind, LucideIcon> = {
  chat: MessageSquare, terminal: SquareTerminal, task: SquareKanban, project: Folder, file: File, folder: FolderOpen, agent: Bot, channel: Hash,
};
