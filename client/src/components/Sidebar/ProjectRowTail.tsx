import { fillsRow } from '../../lib/rowState';
import { Kanban, SquareTerminal } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { boardIdForPath } from '../../lib/board';
import { openChatWithQuestions } from '../../state/chatQuestions';
import { useProjectWorkStart } from '../../state/signals';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { RowCounts, type RowSegment } from './RowCounts';
import { RowEnd } from './RowEnd';
import { cardsBeyond, type RowTotals } from './rowTotals';
import { useProjectRowState, type ProjectRowSignals } from './useProjectRowState';
import { useQuestionSegment } from './useChatCounts';
import { totalSegments } from './useRowTotals';
import { useOutsideAgents } from '../../state/outsideAgents';
import { workCountText } from './workCountText';

/**
 * The counts and the end of a project's row, in the shape of every other row:
 * what its rows hold, summed, open or folded. Its cards are those of its board,
 * whoever opened them, and the ones its chats opened on other boards. Folded,
 * the row wears the most urgent state inside; open, it is quieter.
 */
export function ProjectRowTail({ signals, name, totals, openCards, onOpenBoard, onToggle, lastActivity }: {
  signals: ProjectRowSignals;
  name: string;
  totals: RowTotals;
  /** The open cards of its own board. */
  openCards: number;
  onOpenBoard?: () => void;
  onToggle: () => void;
  lastActivity?: number | string | null;
}) {
  const tr = useT();
  const { projectPath, here, folded } = signals;
  const since = useProjectWorkStart(projectPath);
  const state = useProjectRowState(signals);
  const counts = useBoardWorkCounts(projectPath, useBoardAttention(projectPath).count);
  const beyond = cardsBeyond(totals.cards, new Set([boardIdForPath(projectPath)]));
  const waits = (counts.find((c) => c.kind === 'needsYou')?.n ?? 0) + beyond.waiting;
  const running = (counts.find((c) => c.kind === 'working')?.n ?? 0) + beyond.working;
  const cards = openCards + beyond.open;
  const asked = useQuestionSegment(here, state, openChatWithQuestions);
  const board: RowSegment | null = onOpenBoard && cards > 0 ? {
    id: 'cards', icon: Kanban, n: cards, split: { waiting: waits, working: running }, urgent: waits > 0, onPress: onOpenBoard, testId: `project-board-${name}`,
    working: running > 0,
    label: [tr('sidebar.projectBoard', { name }), cards === 1 ? tr('sidebar.cards.one') : tr('sidebar.cards.many', { n: cards }), ...counts.map((c) => workCountText(tr, c))].join(' · '),
  } : null;
  const outside = useOutsideAgents(projectPath);
  const segments = totalSegments(tr, totals, 'project', board, { onPress: onToggle, expanded: !folded });
  if (asked) segments.push(asked);
  if (outside) segments.push({ id: 'outside', icon: SquareTerminal, n: outside.n, label: outside.label, testId: 'project-hub-working' });
  return (
    <>
      <RowCounts segments={segments} name={name} lead={16} whole quiet={!folded} yields={totals.working > 0 && fillsRow(state)} />
      <RowEnd state={state} since={state === 'working' ? since : null} last={lastActivity} plain={!folded} />
    </>
  );
}
