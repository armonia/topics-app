import { Kanban } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '@/lib/board';
import { buildTaskLink, openTaskInApp } from '@/lib/openTaskLink';
import { openTopicInApp } from '@/lib/deepLinkEntry';
import { taskCardPhase } from '@/lib/taskCardState';
import { WorkedMinutes, WorkMeter } from '@/components/Board/WorkMeter';
import { cardWork } from '@/lib/meterReading';
import { NestedRow } from './NestedRow';
import { RowEnd, RowSign } from './RowEnd';
import type { RowState } from '@/lib/rowState';

/** What the chip of a chat that opened cards says and does. */
export interface TopicCardsChipState {
  /** Its own and those of the chats nested under it. */
  cards: readonly BoardTask[];
  /** The chat is open: its children (sub-agents and cards) show under it. */
  open: boolean;
  /** Opens and closes the chat's children, like the row's chevron. */
  onToggle: () => void;
}

/**
 * A card row opens the card on the board AND brings the focus to the chat that
 * owns it (Attilio, 15/12: the tabs follow the cards). The chat goes last, so
 * it is the tab left in front. The board drawer's own opening stays as it is:
 * see board-card-vs-session.
 */
// Safety net: if the board never says it opened the card, the chat is asked anyway.
const CHAT_FOCUS_FALLBACK_MS = 3000;

function openCardWithChat(taskId: string, topicId: string): void {
  // The board holds the focus until it announces the card is open
  // (`topics:task-opened`): asking for the chat before that, the board wins.
  let done = false;
  const focusChat = () => {
    if (done) return;
    done = true;
    window.removeEventListener('topics:task-opened', focusChat);
    clearTimeout(timer);
    // One tick later, after the listener that releases the board's focus intent.
    setTimeout(() => openTopicInApp({ topicId }), 0);
  };
  const timer = setTimeout(focusChat, CHAT_FOCUS_FALLBACK_MS);
  window.addEventListener('topics:task-opened', focusChat);
  openTaskInApp({ taskId });
}

/**
 * The open cards a chat opened, under that chat's row once the chat is opened
 * (its chevron or one of its chips), one level deeper like its sub-agents. Each row opens its card on the
 * board.
 */
export function TopicCardRows({ cards, depth, topicId }: { cards: readonly BoardTask[]; depth: number; topicId: string }) {
  const tr = useT();
  return (
    <>
      {cards.map((c) => {
        const phase = taskCardPhase(c);
        const state: RowState = phase === 'working' ? 'working' : phase === 'review' ? 'needs-you' : 'still';
        const own = cardWork(c);
        const work = c.status === 'in_progress' && own.state !== 'done' ? own : null;
        return (
          <NestedRow
            key={c.id}
            icon={Kanban}
            name={c.text}
            depth={depth}
            onOpen={() => openCardWithChat(c.id, topicId)}
            openLabel={tr('objectMenu.openTask')}
            linkOf={() => buildTaskLink(c.id, c.text)}
            data-testid="topic-card-row"
            data-phase={phase}
            // The line lies under the name without moving it: this row has one line of words, at work or not.
            under={work && !work.held && <WorkMeter size="column" work={work} className="absolute inset-x-0 bottom-0.5 md:bottom-0 coarse:bottom-0.5" />}
            // A card that waits says what for in place of the line, beside the name: this row has no second line of words.
            beside={work?.held && <span data-testid="card-held" data-reason={work.held.reason} title={tr(`meter.why.${work.held.reason}`)} className="shrink-0 whitespace-nowrap text-mini text-app-text-secondary">{tr(`sidebar.cards.held.${work.held.reason}`)}</span>}
            sign={<RowSign state={state} label={phase === 'review' ? tr('sidebar.cards.review') : undefined} />}
            end={<RowEnd
              state={state}
              since={phase === 'review' ? Date.parse(c.updatedAt) : null}
              last={c.updatedAt}
              time={work ? <WorkedMinutes work={work} /> : undefined}
            />}
          />
        );
      })}
    </>
  );
}
