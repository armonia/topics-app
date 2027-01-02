import { Kanban } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import type { BoardTask } from '@/lib/board';
import { buildTaskLink, openTaskInApp } from '@/lib/openTaskLink';
import { openTopicInApp } from '@/lib/deepLinkEntry';
import { cardFact, cardWaits } from '@/lib/cardFact';
import { taskCardPhase } from '@/lib/taskCardState';
import { WorkedMinutes } from '@/components/Board/WorkMeter';
import { cardWork } from '@/lib/meterReading';
import { NestedRow } from './NestedRow';
import { RowLine } from './RowLine';
import { RowEnd, RowSign } from './RowEnd';
import { FACT_SIGNALS, fillsRow, signOf } from '@/lib/rowState';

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
  const locale = useLocale();
  return (
    <>
      {cards.map((c) => {
        const phase = taskCardPhase(c);
        const waits = cardWaits(c, tr, locale);
        const state = cardFact(c, waits);
        // It asks while its agent is on it: the card's own word for a question that stops nobody.
        const going = state === 'needs-you' && c.status !== 'review' && c.dispatchState === 'working';
        const own = cardWork(c);
        const work = c.status === 'in_progress' && own.state !== 'done' ? own : null;
        return (
          <NestedRow
            key={c.id}
            icon={signOf(state, going) ?? Kanban}
            iconInk={fillsRow(state) ? 'text-inherit' : signOf(state) ? FACT_SIGNALS[state].ink : undefined}
            iconSays={state === 'waiting' && waits ? `${c.text} · ${waits}` : undefined}
            data-row-state={state}
            name={c.text}
            depth={depth}
            onOpen={() => openCardWithChat(c.id, topicId)}
            openLabel={tr('objectMenu.openTask')}
            linkOf={() => buildTaskLink(c.id, c.text)}
            data-testid="topic-card-row"
            data-phase={phase}
            under={state === 'working' && <RowLine work={work} leads={1} />}
            // A card that waits says what for in place of the line, beside the name: this row has no second line of words.
            beside={work?.held && <span data-testid="card-held" data-reason={work.held.reason} title={tr(`meter.why.${work.held.reason}`)} className="shrink-0 whitespace-nowrap text-mini text-app-text-secondary">{tr(`sidebar.cards.held.${work.held.reason}`)}</span>}
            sign={<RowSign state={state} led going={going} atWork={Number(going)} label={state === 'needs-you' && phase === 'review' ? tr('sidebar.cards.review') : undefined} />}
            end={<RowEnd
              state={state}
              since={state === 'needs-you' ? Date.parse(c.updatedAt) : null}
              last={c.updatedAt}
              time={work ? <WorkedMinutes work={work} /> : undefined}
            />}
          />
        );
      })}
    </>
  );
}
