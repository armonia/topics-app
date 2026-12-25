import { Bot, KanbanSquare } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '@/lib/board';
import { openTaskInApp } from '@/lib/openTaskLink';
import { openTopicInApp } from '@/lib/deepLinkEntry';
import { PHASE_GLYPH, taskCardPhase } from '@/lib/taskCardState';
import { STATUS_INK } from '../../lib/statusVisual';
import { COLUMN_GAP, ROW_H, ROW_INSET, ROW_STEP, SIDEBAR_INDENT_STEP } from '@/lib/selectionStyles';
import { cn } from '@/lib/utils';
import { Button } from '../../ui/primitives/Button';
import { TaskActionLoader } from '@/components/Layout/StreamingIndicator';
import { StatusIcon } from '@/components/Board/atoms';
import { WorkedMinutes, WorkMeter } from '@/components/Board/WorkMeter';
import { cardWork } from '@/lib/meterReading';
import { cardsNestSignal } from './topicCards';
import { RowChip, RowCountChip } from './RowCountChip';
import type { SubagentsToggleState } from './SubagentsToggle';

/** What the chip of a chat that opened cards says and does. */
export interface TopicCardsChipState {
  cards: readonly BoardTask[];
  /** The chat is open: its children (sub-agents and cards) show under it. */
  open: boolean;
  /** Opens and closes the chat's children, like the row's chevron. */
  onToggle: () => void;
}

/**
 * The count of the open cards a chat opened, as a chip beside the chat's name
 * (asked on 17/12: "not under the tab but right inside the tab, as if it
 * were a sub-agent"). The chat stays ONE row: the chip is the same one
 * that counts its sub-agents (`RowCountChip`), and like it opens the chat's
 * children under the row. Its glyph takes the ink of the one signal of the
 * cards: working while one is worked, the wait ink while one waits for review
 * or in the queue.
 */
export function TopicCardsChip({ state, onFill }: { state: TopicCardsChipState; onFill: boolean }) {
  const { cards, open, onToggle } = state;
  const { signal, label, ink } = useCardsSign(cards);
  return (
    <RowCountChip
      icon={KanbanSquare}
      count={cards.length}
      label={label}
      ink={ink}
      signal={signal ?? undefined}
      open={open}
      onToggle={onToggle}
      onFill={onFill}
      testId="topic-cards-chip"
    />
  );
}

/** The one signal of a chat's cards: its words and its ink. */
function useCardsSign(cards: readonly BoardTask[]) {
  const tr = useT();
  const signal = cardsNestSignal(cards);
  const count = cards.length === 1 ? tr('sidebar.cards.one') : tr('sidebar.cards.many', { n: cards.length });
  const signalWords = signal === 'working' ? tr('sidebar.cards.working')
    : signal === 'review' ? tr('sidebar.cards.review')
      : signal === 'todo' ? tr('sidebar.cards.waiting') : '';
  return {
    signal,
    label: signalWords ? `${count} · ${signalWords}` : count,
    ink: signal === 'working' ? STATUS_INK.working : signal ? STATUS_INK.wait : undefined,
  };
}

/**
 * Sub-agents and cards in ONE chip, for a row whose questions need the room:
 * the two glyphs with their inks, the numbers in its label. As wide as one of
 * the chips it stands for, so the name keeps its room when a question arrives.
 */
export function ChildrenChip({ subagents, cards, onFill }: { subagents: SubagentsToggleState; cards: TopicCardsChipState; onFill: boolean }) {
  const sign = useCardsSign(cards.cards);
  return (
    <RowChip label={`${subagents.label} · ${sign.label}`} onPress={cards.onToggle} expanded={cards.open} onFill={onFill} testId="chat-children-chip" className="!gap-0.5">
      <Bot size={11} aria-hidden="true" className={cn('flex-shrink-0', !onFill && (subagents.needsYou ? STATUS_INK.wait : subagents.agents > 0 && STATUS_INK.working))} />
      <KanbanSquare size={11} aria-hidden="true" className={cn('flex-shrink-0', !onFill && sign.ink)} />
    </RowChip>
  );
}

// The design system's small ghost button, kept dense: regular weight like the
// sub-agent rows, and as high as its row (`ROW_H`: 44 under a finger), so a card
// nested under a chat keeps the step of the rows around it.
const NEST_BUTTON = '!h-full !font-normal !justify-start min-w-0';
// The ghost button's own side padding (`px-2` of size `sm`): taken off the indent
// so its content starts in the column a plain row of that level would, which is
// its chat's name column.
const BUTTON_PAD = 8;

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
        const own = cardWork(c);
        const work = c.status === 'in_progress' && own.state !== 'done' ? own : null;
        return (
          // The same base and the same step as every child row (`rowIndent`, index.css).
          <div
            key={c.id}
            data-testid="topic-card-row"
            data-phase={phase}
            title={c.text}
            className={`nested-card-row flex min-w-0 ${ROW_STEP} ${ROW_H}`}
            style={{ marginInline: `var(--row-base-end, ${ROW_INSET}px)`, paddingLeft: `calc(var(--row-base, ${ROW_INSET}px) - var(--row-base-end, ${ROW_INSET}px) + var(--row-px, ${BUTTON_PAD}px) + ${depth * SIDEBAR_INDENT_STEP - BUTTON_PAD}px)` }}
          >
            <Button variant="ghost" size="sm" onClick={() => openCardWithChat(c.id, topicId)} className={cn(NEST_BUTTON, 'flex-1 !shrink')}>
              <span className="flex h-full w-full min-w-0 items-center" style={{ gap: COLUMN_GAP }}>
                {phase === 'working'
                  ? <TaskActionLoader taskId={c.id} size={12} className="flex-shrink-0" />
                  : <span className="flex-shrink-0 inline-flex"><StatusIcon status={PHASE_GLYPH[phase]} className="h-3 w-3" /></span>}
                {/* The line lies under the name without moving it: this row has one line of words, at work or not. */}
                <span className="relative flex h-full min-w-0 flex-1 items-center">
                  <span className="truncate">{c.text}</span>
                  {work && !work.held && <WorkMeter size="column" work={work} className="absolute inset-x-0 bottom-1 md:bottom-0.5 coarse:bottom-1" />}
                </span>
                {/* A card that waits says what for in place of the line, beside the name: this row has no second line of words. */}
                {work?.held && <span data-testid="card-held" data-reason={work.held.reason} title={tr(`meter.why.${work.held.reason}`)} className="shrink-0 whitespace-nowrap text-mini text-app-text-secondary">{tr(`sidebar.cards.held.${work.held.reason}`)}</span>}
                {work && <WorkedMinutes work={work} />}
              </span>
            </Button>
          </div>
        );
      })}
    </>
  );
}
