/**
 * How wide each tab wants to be for its name to be whole (LAYOUT-TABS-01),
 * read from the DOM: the text's own width, which a truncated label still knows,
 * plus everything else the tab draws around it. Nothing here depends on the
 * pointer or on which tab is in front, so neither can move a width.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { takeGivenName } from '../../state/inlineRename';
import { getTerminalSessionFromPaneId } from '../../state/pane/adapters/paneConfig';

const NAME_TAB_MIN_PX = 96;
/** What a name takes before the strip starts to squeeze anybody. */
const NAME_TAB_MAX_PX = 320;
/** And what a longer one grows to where the strip has room left (`wholePx`): some hundred and ten letters. */
export const WHOLE_NAME_MAX_PX = 720;
/** The gap before the project numbers, in a full tab. */
const FULL_GAP_PX = 8;
/** What the padding of a full tab adds over a squeezed one. */
const TIGHT_PADDING_PX = 12;

interface Measure { textPx: number; chromePx: number }

function textWidth(label: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(label);
  // jsdom has no layout, and no rect on a range.
  return range.getBoundingClientRect?.().width ?? 0;
}

/**
 * Whether a tab keeps its width when its title changes by itself. A web page and a
 * terminal change title all the time. A chat gets a name a couple of times in its
 * life, and takes the room for it.
 */
export function holdsTitleWidth(
  pane: { id: string; type: string; title?: string; terminalSessionId?: string } | undefined,
  sessions: readonly { id: string; name: string }[],
): boolean {
  if (pane?.type !== 'terminal') return pane?.type !== 'chat';
  // Until its session has loaded, a terminal wears a stand-in.
  const sessionId = pane.terminalSessionId ?? getTerminalSessionFromPaneId(pane.id);
  return sessions.some((s) => s.id === sessionId && s.name === pane.title);
}

/**
 * The value of the last render, for a function that outlives it. A hook of its
 * own: a caller's closure named inside `useTabNameWidths` would be kept by every
 * function it returns, and with it all the bar's render saw (LEAK-02).
 */
function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => { ref.current = value; });
  return ref;
}

/**
 * `widthOf` is the width of a tab for its name, or `fallback` before it was ever
 * measured; `floor` is the least a type of tab takes, whatever its name, and `max` the most.
 * `isCut` says the name does not fit even the widest tab.
 *
 * A title that keeps changing by itself moves no tab: once read, its width is held
 * until `order` (the tabs, in their order) changes, the strip calls `remeasure`
 * for a new width of its own, or the person renames that tab. `isHeld` says which
 * tabs have such a title; the others take the width of every name they get.
 */
export function useTabNameWidths(
  stripRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  order: string,
  isHeld: (paneId: string) => boolean = () => true,
  /** Above zero while a divider moves: nothing is read until its release calls `remeasure`. */
  dragDepth?: RefObject<number>,
) {
  const [measures, setMeasures] = useState<ReadonlyMap<string, Measure>>(() => new Map());
  const [, setFontsReady] = useState(false);
  /** The tabs whose text width is held. */
  const heldRef = useRef<Set<string>>(new Set());
  /** The words each tab wore at the last read. */
  const wordsRef = useRef<Map<string, string>>(new Map());
  /** The widths each tab has taken with the words it wears. */
  const seenRef = useRef<Map<string, Set<number>>>(new Map());
  const orderRef = useRef(order);
  const readRef = useRef<() => void>(() => {});
  const isHeldRef = useLatest(isHeld);

  useEffect(() => {
    void document.fonts?.ready.then(() => {
      heldRef.current.clear();
      setFontsReady(true);
    });
  }, []);

  const read = () => {
    const strip = stripRef.current;
    if (!enabled || !strip || (dragDepth && dragDepth.current > 0)) return;
    const next = new Map(measures);
    let changed = false;
    for (const tab of strip.querySelectorAll<HTMLElement>('[role="tab"][data-pane-id]')) {
      const label = tab.querySelector<HTMLElement>('[data-testid="pane-tab-label"]');
      if (!label || label.clientWidth <= 0) continue;
      const paneId = tab.dataset.paneId!;
      const was = next.get(paneId);
      // Only a tab whose words changed can have taken the name just typed:
      // another may have been wearing the same one all along.
      const words = label.textContent ?? '';
      const reworded = words !== wordsRef.current.get(paneId);
      const renamed = reworded && takeGivenName(words);
      if (reworded) seenRef.current.delete(paneId);
      wordsRef.current.set(paneId, words);
      const held = was && heldRef.current.has(paneId) && !renamed;
      const textPx = held ? was.textPx : Math.ceil(textWidth(label));
      if (textPx <= 0) continue;
      if (isHeldRef.current(paneId)) heldRef.current.add(paneId);
      // The address beside the name (`.tab-words`) only takes what the name leaves: it asks for no width.
      const room = (label.closest<HTMLElement>('.tab-words') ?? label).clientWidth;
      // A squeezed tab has tighter padding: its chrome is read only when full.
      const numbers = tab.querySelector<HTMLElement>('[data-testid="tab-project-numbers"]');
      const chromePx = tab.dataset.tabDensity === 'full'
        ? tab.offsetWidth - room - (numbers ? numbers.offsetWidth + FULL_GAP_PX : 0)
        : was?.chromePx ?? tab.offsetWidth - room + TIGHT_PADDING_PX;
      if (was && Math.abs(was.textPx - textPx) <= 1 && Math.abs(was.chromePx - chromePx) <= 1) continue;
      // Two readings that alternate would draw the bar forever: with the same
      // words, a tab never goes back down to a width it already had. It stays
      // on the wider of the two, where the name is whole.
      const seen = seenRef.current.get(paneId) ?? new Set<number>();
      seenRef.current.set(paneId, seen);
      const total = textPx + chromePx;
      if (was && seen.has(total) && total <= was.textPx + was.chromePx) continue;
      seen.add(total);
      next.set(paneId, { textPx, chromePx });
      changed = true;
    }
    if (changed) setMeasures(next);
  };

  // After every commit: a tab's icons can change without anything here knowing
  // it. The measure is set only when it moved, so the next commit finds it equal.
  useLayoutEffect(() => {
    if (orderRef.current !== order) {
      heldRef.current.clear();
      seenRef.current.clear();
    }
    orderRef.current = order;
    readRef.current = read;
    readRef.current();
  });

  const remeasure = useCallback(() => {
    heldRef.current.clear();
    seenRef.current.clear();
    readRef.current();
  }, []);

  const widthOf = useCallback((paneId: string, fallback: number, floor = NAME_TAB_MIN_PX, max = NAME_TAB_MAX_PX): number => {
    const measure = enabled ? measures.get(paneId) : undefined;
    if (!measure) return fallback;
    // One px of slack: a fraction short and the last letter turns into an ellipsis.
    return Math.min(max, Math.max(floor, measure.textPx + measure.chromePx + 1));
  }, [measures, enabled]);
  const isCut = useCallback((paneId: string): boolean => {
    const measure = enabled ? measures.get(paneId) : undefined;
    return !!measure && measure.textPx + measure.chromePx > WHOLE_NAME_MAX_PX;
  }, [measures, enabled]);
  return { widthOf, isCut, remeasure };
}
