import { Kanban } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { rowState } from '../../lib/rowState';
import type { AttentionTier } from '../../types';
import { useProjectLoaderState } from '../../state/agentActionHooks';
import { openChatWithQuestions } from '../../state/chatQuestions';
import { useProjectWorkStart } from '../../state/signals';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { RowCounts, type RowSegment } from './RowCounts';
import { RowEnd } from './RowEnd';
import { useQuestionSegment } from './useChatCounts';
import { workCountText } from './workCountText';

/**
 * The counts and the end of a project's row, in the shape of every other row:
 * its board as a segment of the capsule (the cards that wait for the person,
 * else all the open ones) and, while it is folded, the most urgent state inside.
 */
export function ProjectRowTail({ projectPath, name, folded, tier, here, ringing, ringingWords, openCards, onOpenBoard, lastActivity }: {
  projectPath: string;
  name: string;
  folded: boolean;
  tier: AttentionTier | null;
  /** The chats whose questions no nearer row can say. */
  here: readonly string[];
  /** How many rows inside have something for the person. */
  ringing: number;
  ringingWords?: string;
  openCards: number;
  onOpenBoard?: () => void;
  lastActivity?: number | string | null;
}) {
  const tr = useT();
  const loader = useProjectLoaderState(projectPath);
  const since = useProjectWorkStart(projectPath);
  const state = folded
    ? rowState({ tier, working: loader !== null && loader !== 'waiting', asks: here.length > 0, news: ringing })
    : rowState({ tier: null, asks: here.length > 0 });
  const counts = useBoardWorkCounts(projectPath, useBoardAttention(projectPath).count);
  const waits = counts.find((c) => c.kind === 'needsYou')?.n ?? 0;
  const asked = useQuestionSegment(here, state, openChatWithQuestions);
  const segments: RowSegment[] = asked ? [asked] : [];
  if (onOpenBoard && openCards > 0) {
    segments.push({
      id: 'board', icon: Kanban, n: waits || openCards, urgent: waits > 0, onPress: onOpenBoard, testId: `project-board-${name}`,
      working: counts.some((c) => c.kind === 'working'),
      label: [tr('sidebar.projectBoard', { name }), ...counts.map((c) => workCountText(tr, c))].join(' · '),
    });
  }
  return (
    <>
      <RowCounts segments={segments} name={name} lead={38} />
      <RowEnd
        state={state}
        count={state === 'needs-you' ? Math.max(1, here.length) : state === 'working' ? 1 : ringing}
        label={state === 'still' ? undefined : [tr(`rowState.${state}`), ringingWords].filter(Boolean).join(' · ')}
        since={state === 'working' ? since : null}
        last={lastActivity}
      />
    </>
  );
}
