import type { AttentionTier } from '../../types';
import { rowState, type RowState } from '../../lib/rowState';
import { anyAsks, tierWith, type WantingRow } from './rowTotals';
import { useProjectLoaderState } from '../../state/agentActionHooks';

/** What decides the one state of a project's row. */
export interface ProjectRowSignals {
  projectPath: string;
  folded: boolean;
  tier: AttentionTier | null;
  /** The chats whose questions no nearer row can say. */
  here: readonly string[];
  /** The rows inside with something for the person, at any depth. */
  wanting: readonly WantingRow[];
  /** How many rows inside wait for something that is not the person. */
  waits: number;
}

/** The most urgent state inside a project. Open, its rows say what works: the header keeps only what waits for the person. */
export function useProjectRowState({ projectPath, folded, tier, here, wanting, waits }: ProjectRowSignals): RowState {
  const loader = useProjectLoaderState(projectPath);
  const asks = here.length > 0 || anyAsks(wanting);
  // `pending`: a chat that waits and has no row in there, as the project's tab reads it. The rows alone did not say it.
  return rowState({ tier: tierWith(tier, wanting), working: folded && loader === 'working', waiting: folded && (waits > 0 || loader === 'pending'), asks, news: wanting.length });
}
