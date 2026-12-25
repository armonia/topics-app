import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, List, type LucideIcon } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { searchApi } from '../../lib/api';
import { useFindPaneId } from '../../state/findRegistry';
import { registerPromptStep } from '../../state/promptStep';
import { requestScrollToMessage } from '../../state/scrollToMessage';
import { Button } from '../../ui/primitives/Button';
import { Spinner } from '../Shared/Spinner';
import { promptText, type PromptEntry } from '../../../../shared/prompt-index';
import type { ChatMessage } from '../../types';
import { PromptList } from './PromptList';
import { PromptRail } from './PromptRail';
import { promptEdge, promptLineHeight, promptLineRise, promptLineTop } from './promptLanding';
import { usePromptIndex } from './usePromptIndex';
import { useReadingPrompt } from './useReadingPrompt';

interface PromptNavProps {
  topicId: string;
  sessionKey: string;
  /** The settled rows of the list: a token of the answer does not change them. */
  items: readonly ChatMessage[];
  numbers: ReadonlyMap<string, number>;
  /** The messages above the loaded page are not here yet. */
  partial: boolean;
  /** The transcript's box, whose top the line follows. */
  listRef: RefObject<HTMLElement | null>;
  scrollerEl: HTMLElement | null;
  hidden: boolean;
  /** Height the composer covers at the bottom of the transcript. */
  bottomInset: number;
  isMobile: boolean;
}

/**
 * The person's own messages, one gesture away (CHAT-MYPROMPTS-01, -02): the
 * message being answered by what is on screen stays on one line at the top once
 * it has scrolled out, with the one before, the one after and the whole list.
 * Beside the text, where there is room, the rail shows them all (-03).
 *
 * Laid over the transcript, never in its flow: appearing it moves nothing. A
 * sibling of the `role="log"` box, so a scroll is not announced as a message.
 */
export const PromptNav = memo(function PromptNav({ topicId, sessionKey, items, numbers, partial, listRef, scrollerEl, hidden, bottomInset, isMobile }: PromptNavProps) {
  const tr = useT();
  const paneId = useFindPaneId() ?? topicId;
  const navRef = useRef<HTMLElement>(null);
  const listButtonRef = useRef<HTMLSpanElement>(null);
  const { prompts, rowOf, numberAt } = usePromptIndex(sessionKey, items, numbers, partial);

  /** Where the last jump went. While the reader stays there the line stays too, or the second press of an arrow would find no arrow. */
  const [cursor, setCursor] = useState<{ topicId: string; id: string; n: number; key: number } | null>(null);
  const at = cursor?.topicId === topicId && cursor.n <= prompts.length ? cursor : null;
  const isPromptRow = useCallback((row: number) => numbers.has(items[row]?.id ?? ''), [numbers, items]);
  const reading = useReadingPrompt({
    scrollerEl,
    lineRef: navRef,
    edgePx: promptEdge(isMobile),
    numberAt,
    lastNumber: prompts.length,
    isPromptRow,
    cursorKey: at?.key ?? 0,
    cursorRow: at ? rowOf.get(at.id) ?? -1 : null,
    onCursorLost: useCallback(() => setCursor(null), []),
  });

  const goTo = useCallback((p: PromptEntry) => {
    if (!p.id) return; // counted, not named yet
    setCursor((prev) => ({ topicId, id: p.id, n: p.n, key: (prev?.key ?? 0) + 1 }));
    requestScrollToMessage(topicId, p.id, 'top');
  }, [topicId]);
  const adjacent = (n: number, dir: -1 | 1): PromptEntry | undefined => {
    const p = prompts[n - 1 + dir];
    return p?.id ? p : undefined;
  };

  const n = at?.n ?? reading.n;
  const current = prompts[n - 1];
  const shown = !hidden && !!current?.id && (at !== null || reading.out);

  // From the keyboard the first ⌥↑ goes to the top of the answer being read,
  // which is what «my last message» means at the end of a long one.
  const step = (dir: -1 | 1): boolean => {
    if (hidden || !current) return false;
    const target = dir < 0 && !at && reading.out ? current : adjacent(n, dir);
    if (target) goTo(target);
    return !!target;
  };
  const stepRef = useRef(step);
  useLayoutEffect(() => { stepRef.current = step; });
  useEffect(() => registerPromptStep(paneId, (dir) => stepRef.current(dir)), [paneId]);

  // The line follows the top of the transcript: the find bar or a strip above it push both.
  useLayoutEffect(() => {
    const list = listRef.current;
    const nav = navRef.current;
    if (!list || !nav) return;
    const place = () => {
      nav.style.top = `${promptLineTop(list)}px`;
      nav.style.setProperty('--prompt-line-rise', `${promptLineRise(list)}px`);
      nav.style.left = `${list.offsetLeft}px`;
      nav.style.width = `${list.offsetWidth}px`;
      nav.style.height = `${list.offsetTop + list.offsetHeight - promptLineTop(list)}px`;
    };
    const ro = new ResizeObserver(place);
    ro.observe(list);
    place();
    return () => ro.disconnect();
  }, [listRef]);

  /** The list, opened from the line on the message being read or from a tick of the rail on its own. */
  const [list, setList] = useState<{ from: 'line' | 'rail'; n: number } | null>(null);
  const railAnchorRef = useRef<HTMLElement | null>(null);
  const [openText, setOpenText] = useState<string | null>(null);
  const expanded = shown && openText === current.id;
  const before = adjacent(n, -1);
  const after = adjacent(n, 1);

  // This overlay lies outside the scroller: a wheel over it is still the reader's
  // wheel on the transcript, gesture included. Not React's `onWheel`, which cannot
  // refuse the browser's own scroll.
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || !scrollerEl) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || (e.target as Element).closest('[data-testid="my-prompt-text"], [data-popover]')) return;
      // The gesture alone: WebKit scrolls for a synthetic wheel too.
      scrollerEl.dispatchEvent(new WheelEvent('wheel', { deltaY: Math.sign(e.deltaY) * 0.01 }));
      // A wheel already turning when the line came up under it goes on scrolling
      // the chat by itself, and says so: it cannot be cancelled any more. Adding
      // ours moved the chat twice.
      if (!e.cancelable) return;
      e.preventDefault();
      scrollerEl.scrollBy(0, e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY);
    };
    nav.addEventListener('wheel', onWheel, { passive: false });
    return () => nav.removeEventListener('wheel', onWheel);
  }, [scrollerEl]);

  return (
    <nav ref={navRef} aria-label={tr('chat.prompts.nav')} className="absolute z-10 pointer-events-none">
      {/* Mounted only while it shows: hidden, it would say every message twice to whoever reads the page. */}
      {shown && (
        <div className="transition-opacity duration-instant starting:opacity-0 motion-reduce:transition-none">
          {/* The transcript goes on under the title bar: above the line it would show as a strip of cut text. The
              chat's own ground covers it, short of the scroll bar. On the phone the fade at the top already does. */}
          <div aria-hidden data-testid="my-prompt-ground" className="absolute left-0 right-1.5 bottom-full h-(--prompt-line-rise) bg-surface max-md:hidden" />
          <div
            data-testid="my-prompt-line"
            data-prompt-number={current.n}
            className="pointer-events-auto chat-measure bg-surface border border-t-0 border-app-border rounded-b-md max-md:border-x-0 max-md:rounded-none overflow-hidden"
          >
            <div className="flex items-stretch" style={{ height: promptLineHeight(isMobile) }}>
              <Button
                variant="ghost"
                testId="my-prompt-go"
                title={tr('chat.prompts.goTo', { n: current.n })}
                className="h-full! flex-1 min-w-0 shrink! justify-start! rounded-none! px-4! max-md:px-2! text-compact! font-normal! focus-visible:ring-inset"
                onClick={() => goTo(current)}
              >
                {/* New nodes for a new message: «#9» becoming «#10» would push the text beside it. */}
                <span key={`n-${current.id}`} className="flex-shrink-0 text-mini tabular-nums text-app-text-muted">#{current.n}</span>
                <span key={current.id} className="truncate">{current.text}</span>
                {at && partial && !rowOf.has(at.id) && <Spinner size={12} />}
              </Button>
              <LineButton icon={ArrowUp} label={tr('chat.prompts.prev')} testId="my-prompt-prev" onClick={before && (() => goTo(before))} />
              <LineButton icon={ArrowDown} label={tr('chat.prompts.next')} testId="my-prompt-next" onClick={after && (() => goTo(after))} />
              <span ref={listButtonRef} className="flex">
                <LineButton icon={List} label={tr('chat.prompts.list')} testId="my-prompt-list-open" expanded={list?.from === 'line'} onClick={() => setList((v) => (v ? null : { from: 'line', n }))} />
              </span>
              {/* On a phone the words need that width: the message itself is one tap away. */}
              {!isMobile && (
                <LineButton icon={expanded ? ChevronUp : ChevronDown} label={tr('chat.prompts.full')} testId="my-prompt-expand" expanded={expanded} onClick={() => setOpenText(expanded ? null : current.id)} />
              )}
            </div>
            {expanded && (
              <WholePrompt key={current.id} sessionKey={sessionKey} prompt={current} loaded={items[rowOf.get(current.id) ?? -1]?.content} maxHeight={(scrollerEl?.clientHeight ?? 0) * 0.4} />
            )}
          </div>
        </div>
      )}
      {!isMobile && (
        <PromptRail
          prompts={prompts}
          current={n}
          boxRef={navRef}
          bottomInset={bottomInset}
          onPick={goTo}
          onOpenBand={(anchor, first) => { railAnchorRef.current = anchor; setList({ from: 'rail', n: first.n }); }}
        />
      )}
      <PromptList open={list !== null} anchorRef={list?.from === 'rail' ? railAnchorRef : listButtonRef} beside={list?.from === 'rail'} prompts={prompts} current={list?.n ?? n} onClose={() => setList(null)} onPick={(p) => { setList(null); goTo(p); }} />
    </nav>
  );
});

/** A command of the line, as tall as the line: 44 px wide too under a finger. Without `onClick` there is nowhere to go. */
function LineButton({ icon: Icon, label, testId, expanded, onClick }: { icon: LucideIcon; label: string; testId: string; expanded?: boolean; onClick: (() => void) | undefined }) {
  return (
    <Button
      variant="ghost"
      testId={testId}
      expanded={expanded}
      title={onClick && label}
      className={`h-full! w-7 coarse:w-11 rounded-none! p-0! focus-visible:ring-inset ${onClick ? '' : 'bg-transparent! opacity-40'}`}
      onClick={onClick ?? false}
    >
      <Icon size={14} aria-hidden />
      <span className="sr-only">{label}</span>
    </Button>
  );
}

/** The whole text of a prompt, from its row or, above the loaded page, from the server. */
function WholePrompt({ sessionKey, prompt, loaded, maxHeight }: { sessionKey: string; prompt: PromptEntry; loaded: string | undefined; maxHeight: number }) {
  const [fetched, setFetched] = useState<string | null>(null);
  const missing = loaded === undefined;
  useEffect(() => {
    if (!missing) return;
    let stale = false;
    searchApi.promptText(sessionKey, prompt.id).then(({ text }) => { if (!stale) setFetched(text); }, () => { /* the excerpt stays */ });
    return () => { stale = true; };
  }, [missing, sessionKey, prompt.id]);
  return (
    <div data-testid="my-prompt-text" tabIndex={0} style={{ maxHeight }} className="overflow-y-auto overscroll-contain border-t border-app-border px-4 max-md:px-2 py-2 text-compact text-app-text whitespace-pre-wrap break-words">
      {loaded !== undefined ? promptText(loaded) : fetched ?? prompt.text}
    </div>
  );
}
