import { Bot, Globe, Kanban, MessageCircleQuestion, Server, Volume2 } from 'lucide-react';
import { listenLabel, reachableFromNetwork, type RunningServiceSummary } from '../../../../shared/background-work';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import type { RowState } from '../../lib/rowState';
import { taskCardPhase } from '../../lib/taskCardState';
import { sumQuestions, useQuestionsByChat } from '../../state/chatQuestions';
import { togglePageAudio, useAudiblePages } from '../../state/pageAudio';
import { openUnattendedPage, useUnattendedPages } from '../../state/unattendedPages';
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

/**
 * The servers a chat keeps up. A process meant to stay up is not work in
 * progress: nothing will come back from it and the chat is free, so it is a
 * count and never the row's state. One that just ended is left out, its end is
 * said in the chat. When other devices can open one, the label says so and names
 * only the open addresses, never a loopback one under «LAN».
 */
export function serversSegment(tr: ReturnType<typeof useT>, services: readonly RunningServiceSummary[] | undefined): RowSegment | null {
  const running = (services ?? []).filter((s) => !s.ended);
  if (running.length === 0) return null;
  const lan = running.some((s) => s.listen.some(reachableFromNetwork));
  const where = lan
    ? running.flatMap((s) => s.listen.filter(reachableFromNetwork).map(listenLabel)).join(', ')
    : running.map((s) => (s.listen[0] ? listenLabel(s.listen[0]) : s.description)).join(', ');
  return { id: 'servers', icon: Server, n: running.length, label: tr(lan ? 'topic.serverOnLan' : 'topic.serverOn', { where }), lan, testId: 'row-server-sign' };
}

/** The pages of a chat that can be heard now: who makes the sound, and the click that stops it (MEDIA-07). */
function useSoundSegment(topicId: string | undefined, pages: TopicPagesChipState | undefined): RowSegment | null {
  const tr = useT();
  const playing = useAudiblePages(topicId ? [...new Set([topicId, ...(pages?.pages ?? []).map((p) => p.contextId)])] : []);
  if (playing.length === 0) return null;
  const names = playing.flatMap((id) => pages?.pages.find((p) => p.contextId === id)?.title || []).join(', ');
  return {
    id: 'sound', icon: Volume2, n: playing.length, testId: 'topic-sound-chip',
    label: names ? tr('sidebar.sound.named', { names }) : tr('sidebar.sound'),
    onPress: () => playing.forEach(togglePageAudio),
  };
}

/** The counts of a chat's row, in the order they would give way. */
export function useChatCounts({ topicId, here, state, subagents, cards, pages, servers, onAsk }: {
  topicId?: string;
  here: readonly string[];
  state: RowState;
  subagents?: SubagentsToggleState;
  cards?: TopicCardsChipState;
  pages?: TopicPagesChipState;
  servers?: readonly RunningServiceSummary[];
  onAsk: (topicId: string) => void;
}): RowSegment[] {
  const tr = useT();
  const asked = useQuestionSegment(here, state, onAsk);
  const sound = useSoundSegment(topicId, pages);
  const inUse = useUnattendedPages({ topicId, taskIds: cards?.cards.map((c) => c.id) });
  const out: RowSegment[] = [sound, asked].filter((s) => s !== null);
  if (subagents && subagents.count > 0) {
    out.push({
      id: 'subagents', icon: Bot, n: subagents.count, label: subagents.label, urgent: subagents.needsYou, working: subagents.agents > 0,
      onPress: subagents.onToggle, expanded: subagents.open, testId: 'subagents-chip',
    });
  }
  if (cards) out.push({ ...cardsSegment(tr, cards.cards), onPress: cards.onToggle, expanded: cards.open, testId: 'topic-cards-chip' });
  // Used by an agent with no window showing it: it keeps the app awake, so it is said before the counts that give way (NATDEL-06).
  if (inUse.length > 0) {
    out.unshift({
      id: 'pages', icon: Globe, n: inUse.length, working: true, testId: 'pages-in-use-chip', onPress: () => { void openUnattendedPage(inUse[0]!); },
      label: tr('sidebar.backgroundPages.tip', { sites: [...new Set(inUse.map((p) => p.site))].join(', ') }),
    });
  } else if (pages) {
    out.push({
      id: 'pages', icon: Globe, n: pages.pages.length, onPress: pages.onToggle, expanded: pages.open, testId: 'topic-pages-chip',
      label: pages.pages.length === 1 ? tr('sidebar.pages.one') : tr('sidebar.pages.many', { n: pages.pages.length }),
    });
  }
  const up = serversSegment(tr, servers);
  if (up) out.push(up);
  return out;
}
