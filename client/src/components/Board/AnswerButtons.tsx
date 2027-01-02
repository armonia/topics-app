import '../../lib/i18n-board-words';
import { useEffect, useState, type ReactNode } from 'react';
import { Maximize2, Play } from 'lucide-react';
import { Button, RowButton } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';
import { REFLEX_MS } from '../../lib/answerKeys';
import { getMediaUrl } from '../../lib/api';
import { isVideoPath } from '../../lib/mediaKind';
import { RECOMMENDED_VARIANT, answerLook } from '../../lib/recommendedAnswer';

/** One answer the card offers. The recommended one is filled and comes first. */
export interface CardAnswer {
  id: string;
  label: string;
  /** What choosing it means, under its name. */
  why?: string;
  picture?: string;
  title?: string;
  recommended?: boolean;
  /** The card's own action, with nobody asking: filled, and no one's recommendation. */
  main?: boolean;
  testId?: string;
  /** A second way (the free answer): it opens something instead of deciding, so it weighs less. */
  quiet?: boolean;
  /** Whether what it opens is open. */
  open?: boolean;
  onPick: () => void;
}

const KEY = 'pointer-events-none absolute -left-1.5 -top-2 z-1 hidden rounded bg-black px-1 text-mini font-medium leading-4 text-white '
  + '[@media(hover:hover)_and_(pointer:fine)]:group-focus-visible:inline-block [@media(hover:hover)_and_(pointer:fine)]:group-has-[:focus-visible]:inline-block';

/** The key that gives an answer: drawn over the button's corner only on the card that has the keyboard, so nothing moves. */
function KeyMark({ keys }: { keys: string }) {
  return <span aria-hidden="true" data-testid="answer-key" className={KEY}>{keys}</span>;
}

/** When an answer was last given by a press, on any card. */
let givenAt = -Infinity;

/**
 * Buttons that take the place of the ones just pressed rest for a moment, as the keys do (`REFLEX_MS`): the second tap
 * of a quick two belongs to the question before. `appears`: every time they come, whatever brought them.
 */
function useRest(appears: boolean): boolean {
  const [rests, setRests] = useState(() => appears || performance.now() - givenAt < REFLEX_MS);
  useEffect(() => {
    if (!rests) return;
    const done = setTimeout(() => setRests(false), REFLEX_MS);
    return () => clearTimeout(done);
  }, [rests]);
  return rests;
}

function Answer({ answer, at, enterKey, keys, busy, rests, lost, neutral, className }: { answer: CardAnswer; at: number; enterKey: string | null; keys: boolean; busy: boolean; rests: boolean; lost: boolean; neutral: boolean; className: string }) {
  const tr = useT();
  const look = answerLook(answer);
  const filled = look.filled && !neutral;
  // The word says whose pick it is; the colour only adds to it.
  const pick = look.said && <span className="text-mini font-normal opacity-70"> · {tr('board.review.recommendedPick')}</span>;
  return (
    <span className={`relative flex min-w-0 max-w-full ${className}`}>
      {keys && <KeyMark keys={`${at + 1}${enterKey ?? ''}`} />}
      <Button
        testId={answer.testId ?? `review-answer-${answer.id}`} title={answer.title} answerAt={at} keyShortcuts={String(at + 1)} expanded={answer.open}
        variant={answer.quiet ? 'ghost' : filled ? RECOMMENDED_VARIANT : 'outline'} onClick={busy ? false : () => { givenAt = performance.now(); answer.onPick(); }} resting={rests}
        // An answer is as long as whoever asked wrote it: it wraps, it is never cut.
        className={`${lost ? 'ring-2 ring-amber-500 ' : ''}h-auto! min-h-7 max-w-full shrink! whitespace-normal! py-1 leading-4 coarse:min-h-11 coarse:px-4 ${answer.why || className.includes('flex-1') || className.includes('w-full') ? 'w-full' : ''} ${answer.why ? 'justify-start! text-left' : 'text-center'} ${answer.open ? 'bg-app-hover' : ''} ${answer.quiet ? 'px-0! coarse:min-w-11 coarse:justify-start!' : ''}`}
      >
        {answer.why
          ? <span className="min-w-0 break-words"><span className="block"><span className="font-semibold">{answer.label}</span>{pick}</span><span className={`block text-mini font-normal leading-4 ${filled ? 'text-white/85' : 'text-app-text-secondary'}`}>{answer.why}</span></span>
          : <span className="min-w-0 break-words">{answer.label}{pick}</span>}
      </Button>
    </span>
  );
}

/** Every answer of a card. `marked`: where the arrows are, and `enter` the key that gives that one. */
export function AnswerButtons({ answers, marked, enter, keys = true, busy, even = false, lostAt = -1, neutral = false, appears = false, onPicture }: {
  answers: readonly CardAnswer[];
  marked: number | null;
  enter: string;
  /** The numbers answer here: not while words are being written. */
  keys?: boolean;
  busy: boolean;
  /** One per row, all as wide and centred alike: for answers too long to stand side by side in one shape. */
  even?: boolean;
  /** The answer chosen earlier that never left: ringed, to be confirmed. */
  lostAt?: number;
  /** The question cannot be taken back: no button is filled, the recommended one included. */
  neutral?: boolean;
  /** They always come where a finger may still be answering what was there before: they rest each time. */
  appears?: boolean;
  onPicture: (at: number) => void;
}) {
  const rests = useRest(appears);
  const one = (a: CardAnswer, at: number, className = '') => (
    <Answer key={a.id} answer={a} at={at} keys={keys} busy={busy} rests={rests} lost={at === lostAt} neutral={neutral} className={className} enterKey={at === marked ? enter : null} />
  );
  if (answers.some((a) => a.picture)) {
    return (
      <div className="flex flex-wrap items-end gap-2">
        {answers.map((a, i) => (a.quiet ? one(a, i) : (
          <div key={a.id} className="flex min-w-24 max-w-32 flex-1 flex-col gap-1.5">
            {a.picture && <Thumb path={a.picture} name={a.label} className="h-14 w-full coarse:h-16" onOpen={() => onPicture(i)} />}
            {one(a, i, 'w-full')}
          </div>
        )))}
      </div>
    );
  }
  if (even) return <div className="flex flex-col gap-1.5">{answers.map((a, i) => one(a, i, 'w-full'))}</div>;
  if (answers.some((a) => a.why)) {
    // A row each, and the free answer beside the last one.
    const last = answers.findLastIndex((a) => !a.quiet);
    return <div className="flex flex-wrap items-center gap-1.5">{answers.map((a, i) => one(a, i, a.quiet ? '' : i === last ? 'min-w-1/2 flex-1' : 'w-full'))}</div>;
  }
  return <div className="flex flex-wrap items-center gap-2">{answers.map((a, i) => one(a, i))}</div>;
}

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/** A small picture or clip that opens large over the board. */
export function Thumb({ path, name, more = 0, className, onOpen }: { path: string; name: string; more?: number; className: string; onOpen: () => void }) {
  const tr = useT();
  const [seconds, setSeconds] = useState<number | null>(null);
  const label = tr('board.review.enlarge', { name });
  let picture: ReactNode;
  if (isVideoPath(path)) {
    picture = (
      <>
        <video
          src={getMediaUrl(path)} preload="metadata" muted playsInline tabIndex={-1} className="h-full w-full object-cover"
          onLoadedMetadata={(e) => { const { duration } = e.currentTarget; if (Number.isFinite(duration)) setSeconds(duration); }}
        />
        <span className="absolute bottom-1 left-1 flex items-center gap-0.5 rounded bg-black/70 px-1 text-mini leading-4 text-white">
          <Play className="h-2.5 w-2.5 fill-current" aria-hidden="true" />{seconds !== null && clock(seconds)}
        </span>
      </>
    );
  } else picture = <img src={getMediaUrl(path)} alt="" loading="lazy" draggable={false} className="h-full w-full object-cover object-top" />;
  return (
    <RowButton
      data-testid="review-picture" aria-label={label} title={label} onClick={onOpen}
      className={`relative shrink-0 cursor-zoom-in overflow-hidden rounded-md border border-app-border bg-app-inset ${className}`}
    >
      {picture}
      <span className="absolute right-1 top-1 grid h-4 min-w-4 place-items-center rounded bg-black/60 px-0.5 text-mini leading-4 text-white">
        {more > 0 ? `+${more}` : <Maximize2 className="h-2.5 w-2.5" aria-hidden="true" />}
      </span>
    </RowButton>
  );
}
