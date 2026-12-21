/**
 * The one place a question waits for the person: a deck of cards right above
 * the composer. Open questions (the agent keeps working) and the asks that
 * stop the agent (`ask_user_question`) share it. Only the front card is drawn
 * whole; the others sit behind it showing just their edge, so the deck never
 * takes more than one card of height. A blocking ask is always the front card
 * and says that the agent is waiting.
 */
import { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, BellRing, MessageCircleQuestion } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { OpenQuestion, ToolUserResponse } from '../../types';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { Button } from '../../ui/primitives/Button';
import type { PendingAsk } from '../../state/pendingAsk';
import { OpenQuestionAnswer } from './OpenQuestionAnswer';
import { ToolInputForm } from './ToolInputForm';

export interface BlockingAsk {
  ask: PendingAsk;
  sessionKey: string;
  onSubmit: (response: ToolUserResponse) => Promise<void>;
}

interface Props {
  questions: readonly OpenQuestion[];
  /** Sends the answer to the agent and closes the question; rejects when it did not go. */
  onAnswer: (question: OpenQuestion, answer: string) => Promise<void>;
  /** The ask holding the agent's turn, when its form fits the deck. */
  blocking?: BlockingAsk | null;
}

/** Edges of the cards behind the front one that stay visible; the rest is a «+N». */
export const DECK_VISIBLE_EDGES = 2;
const EDGE_PX = 6;

export function QuestionsDeck({ questions, onAnswer, blocking = null }: Props) {
  const tr = useT();
  const blockingId = blocking?.ask.toolCallId ?? null;
  // A new blocking ask goes on top: the deck jumps to it (state adjusted while rendering, not in an effect).
  const [pos, setPos] = useState({ id: blockingId, index: 0 });
  if (pos.id !== blockingId) setPos({ id: blockingId, index: 0 });
  const index = pos.id === blockingId ? pos.index : 0;
  const setIndex = (next: number | ((i: number) => number)) =>
    setPos((p) => ({ id: blockingId, index: typeof next === 'function' ? next(p.id === blockingId ? p.index : 0) : next }));
  const touchX = useRef<number | null>(null);
  const total = questions.length + (blocking ? 1 : 0);
  const current = Math.min(index, Math.max(total - 1, 0));
  if (total === 0) return null;

  const go = (delta: number) => setIndex((i) => Math.min(Math.max(Math.min(i, total - 1) + delta, 0), total - 1));
  const behind = total - 1 - current;
  const edges = Math.min(behind, DECK_VISIBLE_EDGES);
  const isBlockingFront = !!blocking && current === 0;
  const q = blocking ? questions[current - 1] : questions[current];

  return (
    <div
      data-testid="questions-deck"
      className="relative mx-2 mb-1"
      style={{ paddingBottom: edges * EDGE_PX }}
      onTouchStart={(e) => { touchX.current = e.touches[0]?.clientX ?? null; }}
      onTouchEnd={(e) => {
        const start = touchX.current;
        touchX.current = null;
        const end = e.changedTouches[0]?.clientX;
        if (start == null || end == null || Math.abs(end - start) < 48) return;
        go(end < start ? 1 : -1);
      }}
    >
      {Array.from({ length: edges }, (_, i) => (
        <div
          key={i}
          aria-hidden="true"
          data-testid="questions-deck-edge"
          className={`${CHAT_STRIP_NEUTRAL} !mx-0 !mb-0 absolute h-8 border-app-border`}
          style={{ left: (i + 1) * EDGE_PX, right: (i + 1) * EDGE_PX, bottom: (edges - 1 - i) * EDGE_PX, zIndex: -1 - i }}
        />
      ))}
      {/* Opaque base: the edges behind must not show through the tinted card. */}
      <div className="relative rounded-lg bg-app-bg">
      <div
        key={isBlockingFront ? blockingId : q?.id}
        data-testid={isBlockingFront ? 'deck-blocking-ask' : 'open-question'}
        role="group"
        aria-label={tr('openQuestion.title')}
        className={`${CHAT_STRIP_NEUTRAL} !mx-0 !mb-0 flex max-h-[45vh] flex-col gap-2 overflow-y-auto px-2.5 py-2 motion-safe:animate-[deckIn_160ms_ease-out]`}
      >
        <div className="flex min-w-0 items-center gap-2 text-mini text-app-text-muted">
          {isBlockingFront
            ? <BellRing size={13} className="flex-shrink-0 text-amber-500" aria-hidden="true" />
            : <MessageCircleQuestion size={13} className="flex-shrink-0" aria-hidden="true" />}
          <span className={`min-w-0 flex-1 truncate ${isBlockingFront ? 'font-medium text-app-text' : ''}`} data-testid="questions-deck-kind">
            {isBlockingFront ? tr('questionsDeck.blocking') : tr('questionsDeck.open')}
          </span>
          {behind > DECK_VISIBLE_EDGES && <span data-testid="questions-deck-more" title={tr('questionsDeck.counter', { n: current + 1, total })}>+{behind - DECK_VISIBLE_EDGES}</span>}
          {total > 1 && (
            <>
              <span data-testid="questions-deck-counter" className="tabular-nums">{tr('questionsDeck.counter', { n: current + 1, total })}</span>
              <Button variant="ghost" size="compact" icon={ChevronLeft} testId="questions-deck-prev" title={tr('questionsDeck.prev')} onClick={current === 0 ? false : () => go(-1)}>{null}</Button>
              <Button variant="ghost" size="compact" icon={ChevronRight} testId="questions-deck-next" title={tr('questionsDeck.next')} onClick={current === total - 1 ? false : () => go(1)}>{null}</Button>
            </>
          )}
        </div>
        {isBlockingFront && blocking ? (
          <ToolInputForm schema={blocking.ask.schema} toolCallId={blocking.ask.toolCallId} sessionKey={blocking.sessionKey} onSubmit={blocking.onSubmit} />
        ) : q ? (
          <>
            <span className="text-compact leading-snug text-app-text">{q.question}</span>
            <OpenQuestionAnswer question={q} className="flex" onAnswer={(answer) => onAnswer(q, answer)} />
          </>
        ) : null}
      </div>
      </div>
    </div>
  );
}
