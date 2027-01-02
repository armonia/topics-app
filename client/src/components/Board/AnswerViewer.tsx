import { useLayoutEffect, useRef, useState, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useModalDialog } from '../../hooks/useModalDialog';
import { useT } from '../../hooks/useT';
import { getMediaUrl } from '../../lib/api';
import { useExitGhost } from '../../lib/exitGhost';
import { isVideoPath } from '../../lib/mediaKind';
import { MODAL_LAYER } from '../../lib/modalStyles';
import { RECOMMENDED_VARIANT, answerLook } from '../../lib/recommendedAnswer';
import { Button } from '../../ui/primitives/Button';
import type { CardAnswer } from './AnswerButtons';

/** One picture, with the answer it stands for when it is one of the choices. */
export interface AnswerSlide { path: string; answer?: CardAnswer }

/** A portal hands its events to the card it was opened from: a press here must not open the card, nor pick it up. */
const stop = (e: SyntheticEvent): void => e.stopPropagation();
const KEEP_HERE = { onClick: stop, onPointerDown: stop, onMouseDown: stop, onTouchStart: stop, onKeyDown: stop, onContextMenu: stop, onDoubleClick: stop };

function AnswerButton({ answer, onPick }: { answer: CardAnswer; onPick: (a: CardAnswer) => void }) {
  return (
    <Button
      size="lg" variant={answerLook(answer).filled ? RECOMMENDED_VARIANT : 'outline'} testId={`viewer-answer-${answer.id}`} onClick={() => onPick(answer)}
      className="h-auto! min-h-9 max-w-full whitespace-normal! coarse:min-h-11"
    >{answer.label}</Button>
  );
}

/**
 * THE PICTURES OF A CARD, LARGE, with the answers under them: two choices side by side on a computer, one at a time under
 * the finger on a phone. `answers` are the ones that belong to no picture (approve, send back).
 */
export function AnswerViewer({ question, slides, answers, start, onClose }: {
  question: string;
  slides: readonly AnswerSlide[];
  answers: readonly CardAnswer[];
  start: number;
  onClose: () => void;
}) {
  const tr = useT();
  const panel = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(start);
  useModalDialog({ onClose, panelRef: panel });
  useExitGhost(panel, true, 'modal');
  // The touched picture is the one on screen, and stays so while the others load and resize the rail: WebKit snaps back
  // to the first one at every such change. Whoever scrolls takes over.
  const moved = useRef(false);
  useLayoutEffect(() => {
    const el = rail.current;
    if (!el) return;
    const place = () => { if (!moved.current) el.children[start]?.scrollIntoView({ behavior: 'instant', inline: 'center', block: 'nearest' }); };
    const frame = requestAnimationFrame(place);
    const resized = new ResizeObserver(place);
    for (const slide of el.children) resized.observe(slide);
    el.addEventListener('load', place, true);
    el.addEventListener('scrollend', place);
    place();
    return () => { cancelAnimationFrame(frame); resized.disconnect(); el.removeEventListener('load', place, true); el.removeEventListener('scrollend', place); };
  }, [start]);
  const pick = (a: CardAnswer) => { onClose(); a.onPick(); };
  // Choices are compared: on a computer they are all there. Proofs of one thing are looked at one by one.
  const together = slides.every((s) => s.answer);
  return createPortal(
    <div
      {...KEEP_HERE} ref={panel} role="dialog" aria-modal="true" aria-label={question} data-testid="answer-viewer"
      className={`fixed inset-0 bg-black/90 ${MODAL_LAYER} modal-backdrop-enter flex flex-col items-center justify-center gap-4 py-16 text-white`}
      onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}
    >
      <p className="max-w-3xl px-4 text-center text-prose font-semibold">{question}</p>
      <div
        ref={rail} data-testid="answer-viewer-rail"
        onTouchMove={() => { moved.current = true; }} onWheel={() => { moved.current = true; }} onKeyDown={() => { moved.current = true; }}
        onScroll={(e) => { const el = e.currentTarget; setAt(Math.round(el.scrollLeft / Math.max(1, el.clientWidth))); }}
        className={`flex min-h-0 w-full snap-x snap-mandatory overflow-x-auto scrollbar-none ${together ? 'md:max-w-7xl md:snap-none md:justify-center md:gap-4 md:px-4' : ''}`}
      >
        {slides.map((s) => (
          <figure key={s.path} data-testid="answer-viewer-slide" className={`flex min-h-0 w-full shrink-0 snap-center flex-col items-center gap-3 px-2 ${together ? 'md:w-auto md:flex-1 md:shrink md:px-0' : ''}`}>
            {isVideoPath(s.path)
              ? <video src={getMediaUrl(s.path)} controls muted autoPlay loop playsInline className="min-h-0 max-w-full rounded-lg object-contain" />
              : <img src={getMediaUrl(s.path)} alt={s.answer?.label ?? question} draggable={false} className="min-h-0 max-w-full rounded-lg object-contain" />}
            {s.answer && <AnswerButton answer={s.answer} onPick={pick} />}
          </figure>
        ))}
      </div>
      {slides.length > 1 && (
        <span className={`flex gap-1.5 ${together ? 'md:hidden' : ''}`} role="img" aria-label={tr('questionsDeck.counter', { n: at + 1, total: slides.length })}>
          {slides.map((s, i) => <span key={s.path} className={`h-1.5 w-1.5 rounded-full ${i === at ? 'bg-white' : 'bg-white/40'}`} />)}
        </span>
      )}
      {answers.length > 0 && <div className="flex flex-wrap justify-center gap-2 px-4">{answers.map((a) => <AnswerButton key={a.id} answer={a} onPick={pick} />)}</div>}
      <Button
        testId="answer-viewer-close" variant="ghost" label={tr('lightbox.close')} onClick={onClose}
        className="absolute right-4 top-4 h-11! w-11 bg-white/15 text-white! hover:bg-white/25!"
      ><X className="h-5 w-5" aria-hidden="true" /></Button>
    </div>,
    document.body,
  );
}
