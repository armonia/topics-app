import { Kanban } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { openChatWithQuestions } from '../../state/chatQuestions';
import { useProjectWorkStart } from '../../state/signals';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { RowCounts, type RowSegment } from './RowCounts';
import { RowEnd } from './RowEnd';
import { useProjectRowState, type ProjectRowSignals } from './useProjectRowState';
import { useAsked, useQuestionSegment } from './useChatCounts';
import { workCountText } from './workCountText';

/**
 * The counts and the end of a project's row, in the shape of every other row:
 * its board as a pill (the cards that wait for the person, else all the open
 * ones) and the most urgent state inside. Folded, the row wears that state's
 * colour; open, its rows do, and only the number up here keeps it.
 */
export function ProjectRowTail({ signals, name, askingNames, ringingWords, openCards, onOpenBoard, lastActivity }: {
  signals: ProjectRowSignals;
  name: string;
  /** The names of the chats that ask, for the tooltip of the sign. */
  askingNames: string;
  ringingWords?: string;
  openCards: number;
  onOpenBoard?: () => void;
  lastActivity?: number | string | null;
}) {
  const tr = useT();
  const { projectPath, here, ringing } = signals;
  const since = useProjectWorkStart(projectPath);
  const state = useProjectRowState(signals);
  const counts = useBoardWorkCounts(projectPath, useBoardAttention(projectPath).count);
  const waits = counts.find((c) => c.kind === 'needsYou')?.n ?? 0;
  const { n: asks, first } = useAsked(here);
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
      <RowCounts segments={segments} name={name} lead={46} />
      <RowEnd
        state={state}
        count={state === 'needs-you' ? Math.max(asks, ringing) : state === 'working' ? 1 : ringing}
        label={state === 'still' ? undefined : [tr(`rowState.${state}`), state === 'needs-you' && askingNames, ringingWords].filter(Boolean).join(' · ')}
        since={state === 'working' ? since : null}
        last={lastActivity}
        plain={!signals.folded}
        onPress={state === 'needs-you' && first ? () => openChatWithQuestions(first) : undefined}
      />
    </>
  );
}
