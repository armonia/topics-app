import { useContext } from 'react';
import type { SidebarItem } from '@/lib/buildSidebarItems';
import { RowTotalsContext } from './useRowTotals';
import { tileKey, useQuestionsHere } from './questionPlaces';
import { NO_QUESTIONS, beyondQuestions, useQuestionsByChat, type QuestionsByChat } from '../../state/chatQuestions';

/**
 * A row's notification number beside the questions' chip: what lit it and is
 * not a question the chip already counts. A project counts its lit children,
 * one each, so a child lit only by its question leaves the number.
 */
export function numberBeyondQuestions(item: SidebarItem, questions: QuestionsByChat): { count: number; children: SidebarItem[] } {
  // A project inside a folder answers with its own number, itself already without the questions.
  const rest = (i: SidebarItem): number => i.type === 'project'
    ? numberBeyondQuestions(i, questions).count
    : beyondQuestions(i.notificationCount, (i.topic && questions.get(i.topic.id)) ?? NO_QUESTIONS);
  const children = (item.children ?? []).map((c) => ({ ...c, notificationCount: rest(c) }));
  if (item.type !== 'project') return { count: rest(item), children };
  // The sub-agents too: the project counts every lit chat of its folder, and a folder those of its projects.
  const askedUnder = (items: readonly SidebarItem[]): number => items.reduce((n, c) => n + (c.type === 'project'
    ? askedUnder(c.children ?? [])
    : (c.notificationCount > 0 && rest(c) === 0 ? 1 : 0) + askedUnder(c.subAgents ?? [])), 0);
  return { count: Math.max(0, item.notificationCount - askedUnder(item.children ?? [])), children };
}

/** What a pinned tile counts: its share of the questions (`questionPlaces`), and the number beside it. */
export function useTileNumbers(item: SidebarItem) {
  const questions = useQuestionsByChat();
  return {
    askingChats: useQuestionsHere(tileKey(item.id)),
    shownCount: numberBeyondQuestions(item, questions).count,
  };
}

/** A row of the pinned project waits for something that is not the person, as its row in the column says it. */
export function useTileWaits(item: SidebarItem): boolean {
  const totalsOf = useContext(RowTotalsContext);
  return item.type === 'project' && !!totalsOf && totalsOf([item]).waiting > 0;
}

/** The rows a tile stands for with something for the person: those of a project, those of a chat once a nested one has. */
export function useTileWanting(item: SidebarItem) {
  const totalsOf = useContext(RowTotalsContext);
  if (!totalsOf || (item.type !== 'project' && !item.subAgents?.length)) return undefined;
  const { wanting } = totalsOf([item]);
  return item.type === 'project' || wanting.some((r) => r.id !== item.id) ? wanting : undefined;
}
