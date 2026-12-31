import type { AttentionTier } from '../../types';
import { rowState, type RowState } from '../../lib/rowState';
import { useProjectLoaderState } from '../../state/agentActionHooks';

/** What decides the one state of a project's row. */
export interface ProjectRowSignals {
  projectPath: string;
  folded: boolean;
  tier: AttentionTier | null;
  /** The chats whose questions no nearer row can say. */
  here: readonly string[];
  /** How many rows inside have something for the person. */
  ringing: number;
}

/** The most urgent state inside a project. Open, its rows say what works: the header keeps only what waits for the person. */
export function useProjectRowState({ projectPath, folded, tier, here, ringing }: ProjectRowSignals): RowState {
  const loader = useProjectLoaderState(projectPath);
  return folded
    ? rowState({ tier, working: loader !== null && loader !== 'waiting', asks: here.length > 0, news: ringing })
    : rowState({ tier, asks: here.length > 0, news: ringing });
}
