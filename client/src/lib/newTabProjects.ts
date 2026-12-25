/**
 * The projects the new-tab field offers (NEWTAB-ARC-02): every one with a chat, a
 * folder in the workspace or a window open, the most recently used first. A chat
 * that works in a git worktree counts for its project: a worktree is never one.
 */
export function newTabProjectPaths({ own, workspace, windows, chats, rootOf, isHidden }: {
  /** The project of the tab that asks: always offered, and first. */
  own: string | undefined;
  workspace: readonly string[];
  windows: readonly string[];
  chats: Iterable<{ projectPath?: string | null; updatedAt: string }>;
  rootOf: (path: string) => string;
  isHidden: (path: string) => boolean;
}): string[] {
  const used = new Map<string, string>();
  const note = (path: string, at: string) => {
    const root = rootOf(path);
    if ((used.get(root) ?? '') <= at) used.set(root, at);
  };
  for (const path of [...workspace, ...windows]) note(path, '');
  for (const chat of chats) if (chat.projectPath) note(chat.projectPath, chat.updatedAt);
  if (own) used.set(own, '\uffff');
  return [...used]
    .filter(([path]) => path === own || !isHidden(path))
    .sort((a, b) => b[1].localeCompare(a[1]) || a[0].localeCompare(b[0]))
    .map(([path]) => path);
}
