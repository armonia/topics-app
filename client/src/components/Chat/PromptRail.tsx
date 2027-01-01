import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import { readableDate } from '../../lib/readableDate';
import { bandAt, bandPrompts, RAIL_MIN_PITCH_PX, railBands, railPitch, type PromptEntry } from '../../../../shared/prompt-index';

/** Under this many prompts there is nothing to find. */
const MIN_PROMPTS = 3;
/** 16 px of rail, 6 from the edge (the scroll bar stays free), 2 of air. */
const RAIL_ROOM_PX = 24;
/** Side padding of a message row: the text ends this far inside the column. */
const ROW_PADDING_PX = 16;
/** Free above and below the ticks. */
const RAIL_INSET_PX = 40;
const DRAG_PX = 4;
const PREVIEW_HALF_PX = 40;
/** Tick lengths by distance from the pointer, as a scale of the 8 px at rest: 20, 14, 11. */
const GROWTH = [2.5, 1.75, 1.375];

interface PromptRailProps {
  prompts: readonly PromptEntry[];
  /** Number of the prompt being read. */
  current: number;
  /** The overlay the rail lives in: as wide as the transcript, from its free top down. */
  boxRef: RefObject<HTMLElement | null>;
  /** Height the composer covers at the bottom. */
  bottomInset: number;
  onPick: (p: PromptEntry) => void;
  /** A tick that stands for many: the list, beside the tick, on the first of them. */
  onOpenBand: (anchor: HTMLElement, first: PromptEntry) => void;
}

/**
 * The whole chat as a column of ticks, one per message of the person, or one
 * per group of them when they are more than fit (CHAT-MYPROMPTS-03). It only
 * exists where the column of text leaves room for it.
 */
export function PromptRail({ prompts, current, boxRef, bottomInset, onPick, onOpenBand }: PromptRailProps) {
  const tr = useT();
  const locale = useLocale();
  const columnRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [room, setRoom] = useState({ height: 0, fits: false });

  useLayoutEffect(() => {
    const box = boxRef.current;
    const column = columnRef.current;
    if (!box || !column) return;
    const measure = () => {
      const b = box.getBoundingClientRect();
      const fits = b.right - column.getBoundingClientRect().right + ROW_PADDING_PX >= RAIL_ROOM_PX;
      const height = Math.max(0, Math.round(b.height - bottomInset - RAIL_INSET_PX * 2));
      setRoom((prev) => (prev.fits === fits && prev.height === height ? prev : { fits, height }));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    ro.observe(column);
    measure();
    return () => ro.disconnect();
  }, [boxRef, bottomInset]);

  const bands = useMemo(() => railBands(prompts.length, room.height), [prompts.length, room.height]);
  const pitch = railPitch(bands, room.height);
  const currentBand = bandAt(current - 1, prompts.length, bands);

  /** The place under the pointer or the keyboard: a prompt while dragging and from the keyboard, a tick on hover. */
  const [over, setOver] = useState<{ prompt: number; exact: boolean } | null>(null);
  const drag = useRef<{ y: number; moved: boolean } | null>(null);
  /** Where the pointer last was: WebKit repeats the move of a still one when the page changes under it, and it took the choice back from the keyboard. */
  const pointer = useRef({ x: 0, y: 0 });
  const visible = room.fits && prompts.length >= MIN_PROMPTS && room.height >= RAIL_MIN_PITCH_PX * MIN_PROMPTS;

  const promptUnder = (e: React.PointerEvent<HTMLElement>): number => {
    const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
    return Math.max(0, Math.min(prompts.length - 1, Math.floor((y / (bands * pitch)) * prompts.length)));
  };
  const spot = over && over.prompt < prompts.length ? over : null;
  const overBand = spot ? bandAt(spot.prompt, prompts.length, bands) : -1;
  const [first, last] = bandPrompts(Math.max(0, overBand), prompts.length, bands);
  const single = !!spot && (spot.exact || first === last);
  const shown = spot ? prompts[single ? spot.prompt : first] : undefined;
  const top = RAIL_INSET_PX + (room.height - bands * pitch) / 2;
  const tickY = top + (overBand + 0.5) * pitch;

  return (
    <>
      <div ref={columnRef} className="chat-measure h-0" />
      {visible && (
        <div
          data-testid="my-prompt-rail"
          role="slider"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={tr('chat.prompts.list')}
          aria-valuemin={1}
          aria-valuemax={prompts.length}
          aria-valuenow={shown?.n ?? current}
          aria-valuetext={shown ? `#${shown.n} ${shown.text}` : `#${current}`}
          className="group [[data-work-over]~nav_&]:invisible absolute right-1.5 w-4 pointer-events-auto cursor-pointer touch-none select-none rounded-sm"
          style={{ top, height: bands * pitch }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { y: e.clientY, moved: false };
          }}
          onPointerMove={(e) => {
            if (e.clientX === pointer.current.x && e.clientY === pointer.current.y) return;
            pointer.current = { x: e.clientX, y: e.clientY };
            const d = drag.current;
            if (d && Math.abs(e.clientY - d.y) > DRAG_PX) d.moved = true;
            const exact = !!d?.moved;
            const under = promptUnder(e);
            const prompt = exact ? under : bandPrompts(bandAt(under, prompts.length, bands), prompts.length, bands)[0];
            setOver((prev) => (prev?.prompt === prompt && prev.exact === exact ? prev : { prompt, exact }));
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            drag.current = null;
            if (!d) return;
            const under = promptUnder(e);
            const [a, b] = bandPrompts(bandAt(under, prompts.length, bands), prompts.length, bands);
            if (d.moved || a === b) onPick(prompts[d.moved ? under : a]!);
            else if (anchorRef.current) {
              // Written here, not in the style below: the list stays open after the pointer has gone.
              anchorRef.current.style.top = `${tickY}px`;
              onOpenBand(anchorRef.current, prompts[a]!);
            }
            setOver(null);
          }}
          onPointerCancel={() => { drag.current = null; setOver(null); }}
          onPointerLeave={() => { if (!drag.current) setOver(null); }}
          onBlur={() => setOver(null)}
          onKeyDown={(e) => {
            const at = spot?.prompt ?? Math.max(0, current - 1);
            const to = { ArrowUp: at - 1, ArrowDown: at + 1, PageUp: at - 10, PageDown: at + 10, Home: 0, End: prompts.length - 1 }[e.key];
            if (to !== undefined && !e.altKey && !e.metaKey && !e.ctrlKey) setOver({ prompt: Math.max(0, Math.min(prompts.length - 1, to)), exact: true });
            else if (e.key === 'Enter') onPick(prompts[at]!);
            else if (e.key === 'Escape' && spot) setOver(null);
            else return;
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {Array.from({ length: bands }, (_, i) => {
            const growth = overBand < 0 ? undefined : GROWTH[Math.abs(i - overBand)];
            return (
              <div key={i} aria-hidden className="flex items-center justify-end" style={{ height: pitch }}>
                <div
                  data-tick={i}
                  data-current={i === currentBand ? 'true' : undefined}
                  className={`w-2 h-0.5 rounded-full origin-right transition-[transform,opacity] duration-instant motion-reduce:transition-none ${i === currentBand || i === overBand ? 'bg-app-text' : 'bg-app-text-faint opacity-80 group-hover:opacity-100 group-focus-visible:opacity-100'}`}
                  style={growth ? { transform: `scaleX(${growth})` } : undefined}
                />
              </div>
            );
          })}
        </div>
      )}
      <span ref={anchorRef} aria-hidden className="absolute right-1.5 w-4 h-0" />
      {visible && shown && (
        <div
          data-testid="my-prompt-preview"
          aria-hidden
          className="absolute right-9 w-72 -translate-y-1/2 rounded-lg border border-app-border bg-surface shadow-lg px-3 py-2 pointer-events-none"
          style={{ top: Math.max(PREVIEW_HALF_PX, Math.min(top + bands * pitch, tickY)) }}
        >
          <div className="flex gap-2 text-mini tabular-nums text-app-text-muted">
            <span>{single ? `#${shown.n}` : `#${shown.n} - #${prompts[last]!.n}`}</span>
            <span className="truncate">
              {single ? (shown.at ? readableDate(new Date(shown.at).toISOString(), undefined, locale) : '') : tr('chat.prompts.group', { n: last - first + 1 })}
            </span>
          </div>
          <div className="mt-0.5 text-compact text-app-text line-clamp-2 break-words">{shown.text}</div>
        </div>
      )}
    </>
  );
}
