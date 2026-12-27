import { Bot, Globe, Kanban, MessageCircleQuestion } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import type { RowState } from '../../lib/rowState';
import { taskCardPhase } from '../../lib/taskCardState';
import { sumQuestions, useQuestionsByChat } from '../../state/chatQuestions';
import type { RowSegment } from './RowCounts';
import type { SubagentsToggleState } from './SubagentsToggle';
import type { TopicCardsChipState } from './TopicCardsNest';
import type { TopicPagesChipState } from './TopicPagesNest';

/**
 * The questions as a segment, only while they stop nobody: a row that is itself
 * waiting for the person says so with its sign, and once is enough.
 */
export function useQuestionSegment(here: readonly string[], state: RowState, onAsk?: (topicId: string) => void): RowSegment | null {
  const tr = useT();
  const { open, blocking, chats } = sumQuestions(useQuestionsByChat(), here);
  const n = open + blocking;
  if (n === 0 || state === 'needs-you') return null;
  return {
    id: 'questions', icon: MessageCircleQuestion, n, urgent: true, testId: 'questions-chip',
    label: n === 1 ? tr('questionsChip.one') : tr('questionsChip.many', { n }),
    onPress: onAsk && (() => onAsk(chats[0]!)),
  };
}

/** The questions a row answers for: how many (the amber sign carries the number the capsule leaves out) and whose, the stopped chat first. */
export function useAsked(here: readonly string[]): { n: number; first: string | undefined } {
  const { open, blocking, chats } = sumQuestions(useQuestionsByChat(), here);
  return { n: open + blocking, first: chats[0] };
}

/** Cards as the board counts them: the ones that wait for the person when there are any, else all the open ones. */
export function cardsSegment(tr: ReturnType<typeof useT>, cards: readonly BoardTask[]): Omit<RowSegment, 'testId'> {
  const review = cards.filter((c) => taskCardPhase(c) === 'review').length;
  const all = cards.length === 1 ? tr('sidebar.cards.one') : tr('sidebar.cards.many', { n: cards.length });
  return {
    id: 'cards', icon: Kanban, n: review || cards.length, urgent: review > 0,
    working: cards.some((c) => taskCardPhase(c) === 'working'),
    label: review > 0 ? `${tr('rowState.cardsWait', { n: review })} · ${all}` : all,
  };
}

/** The counts of a chat's row, in the order they would give way. */
export function useChatCounts({ here, state, subagents, cards, pages, onAsk }: {
  here: readonly string[];
  state: RowState;
  subagents?: SubagentsToggleState;
  cards?: TopicCardsChipState;
  pages?: TopicPagesChipState;
  onAsk: (topicId: string) => void;
}): RowSegment[] {
  const tr = useT();
  const asked = useQuestionSegment(here, state, onAsk);
  const out: RowSegment[] = asked ? [asked] : [];
  if (subagents && subagents.count > 0) {
    out.push({
      id: 'subagents', icon: Bot, n: subagents.count, label: subagents.label, urgent: subagents.needsYou, working: subagents.agents > 0,
      onPress: subagents.onToggle, expanded: subagents.open, testId: 'subagents-chip',
    });
  }
  if (cards) out.push({ ...cardsSegment(tr, cards.cards), onPress: cards.onToggle, expanded: cards.open, testId: 'topic-cards-chip' });
  if (pages) {
    out.push({
      id: 'pages', icon: Globe, n: pages.pages.length, onPress: pages.onToggle, expanded: pages.open, testId: 'topic-pages-chip',
      label: pages.pages.length === 1 ? tr('sidebar.pages.one') : tr('sidebar.pages.many', { n: pages.pages.length }),
    });
  }
  return out;
}
