/**
 * Which question the drawer shows, with which answers. The same rule as «For you» and the card of the columns
 * (`forYouSource`): the declared question with its own sentence or answers, else the thread's, else one asked at work.
 */
import { stripMarkdown } from '../../lib/stripMarkdown';
import type { BoardTask, CardComment } from '../../lib/board';
import { isApprovalOnly } from '../../../../shared/workflow';
import { readAsk, readHumanAsk, readOpenQuestions, type AskStep } from './cardAsk';
import { cardConsent } from './cardQuestion';
import { forYouSource } from './forYou/forYouText';
import { usableQuestionOptions } from './taskChoices';
import { drawerSurfaceLabels } from './taskActionWords';

type Tr = (key: string, vars?: Record<string, string | number>) => string;

export interface DrawerAsk {
  from: 'thread' | 'ask' | 'open';
  steps: AskStep[];
  /** The question is about something else than the delivery: the dock says its buttons do not answer it. */
  besideDelivery: boolean;
  /** No filled button in the dock: the box above draws choices of its own, or approving does not answer it. */
  quietDelivery: boolean;
}

export function drawerAsk(task: BoardTask, thread: CardComment | null, tr: Tr): DrawerAsk {
  const declared = !!(task.humanAsk?.trim() || task.openQuestions?.length);
  const source = forYouSource(task, thread);
  // The words the drawer's own buttons draw are not offered a second time beside them.
  const first = (steps: AskStep[], words: readonly string[]): AskStep[] => {
    const usable = usableQuestionOptions(task, words, { t: tr, surfaceLabels: drawerSurfaceLabels(task, tr) });
    return steps.map((s, i) => ({
      ...s, question: stripMarkdown(s.question),
      options: i ? s.options : s.options.filter((o) => usable.includes(o.words)),
    }));
  };
  const out = (from: DrawerAsk['from'], steps: AskStep[]): DrawerAsk => {
    const now = steps[0];
    const beside = !!now && !isApprovalOnly({ question: now.question, options: now.options.map((o) => o.words) });
    return { from, steps, besideDelivery: beside, quietDelivery: beside || steps.some((s) => s.options.length > 0) };
  };
  if (thread && (!declared || source === 'thread')) {
    const steps = readAsk(thread, task.humanAskClass);
    return out('thread', first(steps, steps[0]?.options.map((o) => o.words) ?? []));
  }
  if (source === 'open' && task.openQuestions?.length) {
    return out('open', readOpenQuestions(task.openQuestions).map((s) => ({ ...s, question: stripMarkdown(s.question) })));
  }
  const ask = task.humanAsk?.trim();
  if (!ask) return out('ask', []);
  if (task.humanAskOptions?.length) {
    return out('ask', first(readHumanAsk(stripMarkdown(ask), task.humanAskOptions, task.humanAskClass), task.humanAskOptions));
  }
  return out('ask', [{
    question: stripMarkdown(ask), options: [], consent: cardConsent(task, [], ask),
    askClass: task.humanAskClass ?? null, pictures: [],
  }]);
}
