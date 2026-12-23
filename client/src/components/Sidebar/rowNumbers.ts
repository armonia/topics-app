import type { SidebarItem, SidebarStateBucket } from '@/lib/buildSidebarItems';
import { useTopics } from '../../contexts/TopicsContext';
import { projectChatIds } from '../../state/attentionRollups';
import { NO_QUESTIONS, beyondQuestions, sumQuestions, useQuestionsByChat, type QuestionsByChat } from '../../state/chatQuestions';

/**
 * A row's notification number beside the questions' chip: what lit it and is
 * not a question the chip already counts. A project counts its lit children,
 * one each, so a child lit only by its question leaves the number.
 */
export function numberBeyondQuestions(item: SidebarItem, questions: QuestionsByChat): { count: number; children: SidebarItem[] } {
  const rest = (i: SidebarItem) => beyondQuestions(i.notificationCount, (i.topic && questions.get(i.topic.id)) ?? NO_QUESTIONS);
  const children = (item.children ?? []).map((c) => ({ ...c, notificationCount: rest(c) }));
  const asked = (item.children ?? []).filter((c, i) => c.notificationCount > 0 && children[i].notificationCount === 0).length;
  return { count: item.type === 'project' ? Math.max(0, item.notificationCount - asked) : rest(item), children };
}

/** The chats the view by state draws in their own section, their sub-agents with them, instead of in their project. */
export function liftedChatIds(groups: Record<SidebarStateBucket, SidebarItem[]> | null): Set<string> {
  const ids = (items: readonly SidebarItem[]): string[] => items.flatMap((i) => [...(i.topic ? [i.topic.id] : []), ...ids(i.subAgents ?? [])]);
  return new Set(groups ? ids([...groups['needs-you'], ...groups.finished, ...groups.working]) : []);
}

/** What a pinned tile counts: the row's chip and number; a project says its chats' questions only while it is shut. */
export function useTileNumbers(item: SidebarItem, expanded: boolean) {
  const questions = useQuestionsByChat();
  const topics = useTopics();
  const isProject = item.type === 'project' && !!item.projectPath;
  const { chats: askingChats } = sumQuestions(questions, item.topic ? [item.topic.id] : isProject && !expanded ? projectChatIds(item.projectPath!, topics) : []);
  return {
    askingChats,
    shownCount: askingChats.length > 0 ? numberBeyondQuestions(item, questions).count : item.notificationCount,
    nameOf: isProject ? (id: string) => topics[id]?.name : undefined,
  };
}
