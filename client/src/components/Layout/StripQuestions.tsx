/**
 * The questions of the tabs a full strip has scrolled out of sight (LAYOUT-TABS-02):
 * one amber number that stays at the end of the strip. A tab in sight carries its
 * own, so it is not counted here: the same question is never said twice. Drawn only
 * when the tabs overflow without it: else the room it takes cut the last tab, and that kept it there.
 */
import { useEffect, useState, type RefObject } from 'react';
import { cn } from '@/lib/utils';
import { ASKING_SIGNAL_SURFACE } from '@/lib/selectionStyles';
import { paneChatIds } from '../../state/attentionRollups';
import { openChatWithQuestions, sumQuestions, useQuestionsByChat } from '../../state/chatQuestions';
import type { Pane } from '../../state/pane/types';
import type { Topic } from '../../types';
import { QuestionsChip } from '../Sidebar/QuestionsChip';

/** A tab short of this much of itself has its number cut, or nearly. */
const IN_SIGHT = 0.95;

/** Which of these tabs are not in sight in the strip; `panes` is their ids, joined by spaces. */
function useOutOfSight(stripRef: RefObject<HTMLElement | null>, panes: string): ReadonlySet<string> {
  const [out, setOut] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || !panes || typeof IntersectionObserver === 'undefined') return;
    const now = new Set<string>();
    const observer = new IntersectionObserver((entries) => {
      for (const { target, intersectionRatio } of entries) {
        const id = (target as HTMLElement).dataset.paneId!;
        if (intersectionRatio < IN_SIGHT) now.add(id);
        else now.delete(id);
      }
      setOut(new Set(now));
    }, { root: strip, threshold: [0, IN_SIGHT] });
    for (const id of panes.split(' ')) {
      const tab = strip.querySelector(`[data-pane-id="${CSS.escape(id)}"]`);
      if (tab) observer.observe(tab);
    }
    return () => observer.disconnect();
  }, [stripRef, panes]);
  return out;
}

export function StripQuestions({ stripRef, panes, activePaneId, topics }: {
  stripRef: RefObject<HTMLElement | null>;
  panes: readonly Pane[];
  activePaneId: string | null | undefined;
  topics: Record<string, Topic>;
}) {
  const questions = useQuestionsByChat();
  // The chat in front has its questions on screen, wherever its tab is.
  const asking = panes.flatMap((pane) => {
    if (pane.id === activePaneId) return [];
    const { chats } = sumQuestions(questions, paneChatIds(pane, false, topics));
    return chats.length > 0 ? [{ id: pane.id, chats }] : [];
  });
  const out = useOutOfSight(stripRef, asking.map(({ id }) => id).join(' '));
  const chats = asking.filter(({ id }) => out.has(id)).flatMap((tab) => tab.chats);
  return chats.length === 0 ? null : (
    <span className={cn('shrink-0 flex items-center rounded-md app-no-drag', ASKING_SIGNAL_SURFACE)} data-testid="strip-questions">
      <QuestionsChip topicIds={chats} onOpen={openChatWithQuestions} onFill />
    </span>
  );
}
