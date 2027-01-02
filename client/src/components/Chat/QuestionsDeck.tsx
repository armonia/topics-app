/**
 * The one place a question waits for the person: a deck of cards right above
 * the composer. Open questions (the agent keeps working) and the asks that
 * stop the agent (`ask_user_question`) share it. Only the front card is drawn
 * whole; the others sit behind it showing just their edge, so the deck never
 * takes more than one card of height. A blocking ask is always the front card
 * and says that the agent is waiting. A card with pictures may be taller than
 * the others, because the person decides by looking: it opens with them in
 * view, and folds to its question when the conversation is needed.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { OpenQuestion, ToolUserResponse } from '../../types';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { Button } from '../../ui/primitives/Button';
import type { PendingAsk } from '../../state/pendingAsk';
import { FACT_SIGNALS } from '../../lib/rowState';
import { AskClassChip } from './AskClassChip';
import { OpenQuestionAnswer, type RenderOptions } from './OpenQuestionAnswer';
import { ToolInputForm } from './ToolInputForm';
import { questionImageRefs } from '../../../../shared/ask-images';

const ASKS = FACT_SIGNALS['needs-you'];
const Stopped = ASKS.sign!;
const Going = ASKS.going!;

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
  /** The answer commits the person even without a class that says so (`cardConsent`). */
  consent?: boolean;
  /** The front card stands in the flow of a page that scrolls (the card drawer on a phone): no ceiling and
   *  no scroller of its own, and a long question shows its first four lines until asked for the rest. */
  flow?: FlowWords;
  /** The surface's own buttons for the choices (`OpenQuestionAnswer`). */
  renderOptions?: RenderOptions;
}

interface FlowWords {
  more: string;
  less: string;
  /** A warning the surface draws on a line of its own: while typing on a phone it stands here, before the
   *  question, so it stays in view and the first answer keeps its room. */
  warning?: string;
}

function FlowQuestion({ text, words }: { text: string; words: FlowWords }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || whole) return;
    const measure = () => setCut(el.scrollHeight - el.clientHeight > 2);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, whole]);
  return (
    <>
      <span ref={ref} data-testid="questions-deck-question" className={`min-w-0 shrink-0 break-words [overflow-wrap:anywhere] text-title font-semibold leading-snug text-app-text ${whole ? '' : 'line-clamp-4 in-data-[keyboard=open]:line-clamp-2'}`}>
        {words.warning && <span data-testid="questions-deck-warning" className="hidden text-compact font-medium text-amber-700 in-data-[keyboard=open]:inline dark:text-amber-400">{words.warning}. </span>}
        {text}
      </span>
      {(cut || whole) && (
        <Button variant="ghost" size="compact" testId="questions-deck-more" expanded={whole} onClick={() => setWhole((v) => !v)} className="-ml-2.25 self-start in-data-[keyboard=open]:hidden">
          {whole ? words.less : words.more}
        </Button>
      )}
    </>
  );
}

/** Edges of the cards behind the front one that stay visible; the rest is a «+N». */
export const DECK_VISIBLE_EDGES = 2;
const EDGE_PX = 8;

export function QuestionsDeck({ questions, onAnswer, blocking = null, consent = false, flow, renderOptions }: Props) {
  const tr = useT();
  const blockingId = blocking?.ask.toolCallId ?? null;
  // A new blocking ask goes on top: the deck jumps to it (state adjusted while rendering, not in an effect).
  const [pos, setPos] = useState({ id: blockingId, index: 0 });
  if (pos.id !== blockingId) setPos({ id: blockingId, index: 0 });
  const index = pos.id === blockingId ? pos.index : 0;
  const setIndex = (next: number | ((i: number) => number)) =>
    setPos((p) => ({ id: blockingId, index: typeof next === 'function' ? next(p.id === blockingId ? p.index : 0) : next }));
  const touchX = useRef<number | null>(null);
  const [foldedId, setFoldedId] = useState<string | null>(null);
  const total = questions.length + (blocking ? 1 : 0);
  const current = Math.min(index, Math.max(total - 1, 0));
  if (total === 0) return null;

  const go = (delta: number) => setIndex((i) => Math.min(Math.max(Math.min(i, total - 1) + delta, 0), total - 1));
  const behind = total - 1 - current;
  const edges = Math.min(behind, DECK_VISIBLE_EDGES);
  const isBlockingFront = !!blocking && current === 0;
  const q = blocking ? questions[current - 1] : questions[current];
  const asks = isBlockingFront && blocking ? (blocking.ask.schema.kind === 'questions' ? blocking.ask.schema.questions : []) : q ? [q] : [];
  const pictured = questionImageRefs(asks).length > 0;
  const frontId = isBlockingFront ? blockingId : q?.id ?? null;
  const folded = pictured && foldedId === frontId;

  return (
    <div
      data-testid="questions-deck"
      className="relative mx-2 mb-1"
      style={{ paddingBottom: edges * EDGE_PX }}
      onTouchStart={(e) => {
        // Not a swipe between questions: a drag in the viewer (React bubbles it here through the
        // portal) or along a row of pictures that scrolls sideways.
        const target = e.target as Element;
        const row = target.closest('[data-testid="open-question-pictures"], [data-testid="ask-question-images"]');
        const scrolls = !!row && [row, ...row.querySelectorAll('div')].some((el) => el.scrollWidth > el.clientWidth);
        touchX.current = e.currentTarget.contains(target) && !scrolls ? e.touches[0]?.clientX ?? null : null;
      }}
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
          className={`${CHAT_STRIP_NEUTRAL} !mx-0 !mb-0 absolute h-8 !border-app-border !bg-app-hover shadow-sm`}
          style={{ left: (i + 1) * EDGE_PX, right: (i + 1) * EDGE_PX, bottom: (edges - 1 - i) * EDGE_PX, zIndex: -1 - i }}
        />
      ))}
      {/* Opaque base: the edges behind must not show through the tinted card. */}
      <div className="relative rounded-lg bg-app-bg">
      <div
        key={frontId}
        data-testid={isBlockingFront ? 'deck-blocking-ask' : 'open-question'}
        role="group"
        aria-label={tr('openQuestion.title')}
        className={`${CHAT_STRIP_NEUTRAL} !mx-0 !mb-0 flex ${flow ? '' : `overflow-y-auto ${pictured ? 'max-h-[min(calc(var(--visible-h)*0.75),calc(var(--visible-h)-18rem))]' : 'max-h-[calc(var(--visible-h)*0.45)]'}`} flex-col gap-2 px-2.5 py-2 deck-enter`}
      >
        {/* On a phone, typing leaves room for the question and its first answer: a lone card drops its title line. */}
        <div className={`flex min-w-0 shrink-0 items-center gap-2 text-mini text-app-text-muted ${flow && total === 1 ? 'in-data-[keyboard=open]:hidden' : ''}`}>
          {isBlockingFront ? <Stopped size={13} className={`flex-shrink-0 ${ASKS.ink}`} aria-hidden="true" /> : <Going size={13} className={`flex-shrink-0 ${ASKS.ink}`} aria-hidden="true" />}
          <span className={`min-w-0 flex-1 truncate ${isBlockingFront ? 'font-medium text-app-text' : ''}`} data-testid="questions-deck-kind">
            {isBlockingFront ? tr('questionsDeck.blocking') : tr('questionsDeck.open')}
          </span>
          <AskClassChip askClass={isBlockingFront ? undefined : q?.class} />
          {total > 1 && (
            <>
              <span data-testid="questions-deck-counter" className="tabular-nums">{tr('questionsDeck.counter', { n: current + 1, total })}</span>
              <Button variant="ghost" size="compact" icon={ChevronLeft} testId="questions-deck-prev" title={tr('questionsDeck.prev')} onClick={current === 0 ? false : () => go(-1)}>{null}</Button>
              <Button variant="ghost" size="compact" icon={ChevronRight} testId="questions-deck-next" title={tr('questionsDeck.next')} onClick={current === total - 1 ? false : () => go(1)}>{null}</Button>
            </>
          )}
          {pictured && (
            <Button variant="ghost" size="compact" icon={folded ? ChevronUp : ChevronDown} expanded={!folded} testId="questions-deck-fold" onClick={() => setFoldedId(folded ? null : frontId)}>
              {folded ? tr('questionsDeck.unfold') : tr('questionsDeck.fold')}
            </Button>
          )}
        </div>
        {folded && <span className="min-w-0 truncate text-compact leading-snug text-app-text" data-testid="questions-deck-folded">{asks[0]?.question}</span>}
        {/* Hidden, not unmounted: an answer half written survives the fold. */}
        <div className={folded ? 'hidden' : 'contents'}>
        {isBlockingFront && blocking ? (
          <ToolInputForm inDeck schema={blocking.ask.schema} toolCallId={blocking.ask.toolCallId} sessionKey={blocking.sessionKey} onSubmit={blocking.onSubmit} />
        ) : q ? (
          <>
            {flow ? <FlowQuestion text={q.question} words={flow} />
              : <span className="min-w-0 shrink-0 break-words [overflow-wrap:anywhere] text-title font-semibold leading-snug text-app-text">{q.question}</span>}
            <OpenQuestionAnswer question={q} consent={consent} renderOptions={renderOptions} className="flex min-h-0" onAnswer={(answer) => onAnswer(q, answer)} />
          </>
        ) : null}
        </div>
      </div>
      </div>
    </div>
  );
}
