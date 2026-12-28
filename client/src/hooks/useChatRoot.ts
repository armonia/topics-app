/**
 * The folder the relative paths of a chat are read from (CHAT-USAB-19): the
 * chat's worktree when it has one, else its project. `null` while the worktree
 * is being asked, so a new file is not looked up in the project and called gone.
 */
import { useEffect, useState } from 'react';
import { worktreesApi } from '../lib/apiSystem';
import { chatRootOf } from '../lib/fileRefs';
import type { Topic, Worktree } from '../types';

export function useChatRoot({ projectPath, worktreeId }: Pick<Topic, 'projectPath' | 'worktreeId'>): string | null {
  const [asked, setAsked] = useState<{ id: string; worktree: Worktree | null } | null>(null);
  useEffect(() => {
    if (!worktreeId) return;
    let live = true;
    worktreesApi.get(worktreeId)
      .then((worktree) => { if (live) setAsked({ id: worktreeId, worktree }); })
      .catch(() => { if (live) setAsked({ id: worktreeId, worktree: null }); });
    return () => { live = false; };
  }, [worktreeId]);
  return chatRootOf(projectPath, worktreeId, asked?.id === worktreeId ? asked?.worktree : undefined);
}
