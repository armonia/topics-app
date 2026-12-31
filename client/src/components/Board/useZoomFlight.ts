/**
 * THE CARDS TRAVEL when the board changes stop, or when something folded opens:
 * a square grows into its row, a row into its card, and back. A container
 * transform, played in layers cut on the board:
 *
 *  1. `capture`, before the change: where every card, project head and tile is,
 *     a copy of the cards in view, and the SHELL of the row, that is everything
 *     but the cards (frames, heads, counts), which is little;
 *  2. right after the commit, before anything is painted, the anchor project is
 *     scrolled back to where it was;
 *  3. the flight: for every card in view before or after, a copy of its BIGGER
 *     form goes from the old rectangle to the new one, cut to size on the way,
 *     with the smaller form fading on top. The real ones wait, invisible, in
 *     their place, and the shell gives way to the new one.
 *
 * In the same container both layouts keep the order, so on the way no card runs
 * over the next: a row that ends below the column slides past its edge at its
 * own distance. When the cards change container (the tiles of the projects, the
 * columns of the states) the ways cross: there only the squares travel, and a
 * card opens, or closes, in its own place (`Hop`, zoomFlight.ts).
 *
 * WHAT IT COSTS is kept to what is in view. The squares are all drawn on one
 * sheet (`zoomSquares.ts`), with no element and no animation of their own; the
 * clip, the radius and the paint are read once per scroller, kind and look.
 *
 * A change during a flight starts from the rectangles on the screen at that
 * moment. A scroll or a resize ends it at once: a copy cannot follow a scroller.
 * With reduced motion only the anchor is kept.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { animateEl, EASE, MOTION, pageIsHidden } from '../../lib/motion';
import { setFlying } from '../../lib/afterFlight';
import { roomUnderBar } from '../../lib/contentUnderBar';
import { prefersReducedMotion } from '../../lib/reducedMotion';
import { HELD, HOLDS_ATTR } from './zoomHeld';
import {
  along, anchorScroll, areaOf, frameOf, HOP_TRAVEL, hopPath, intersect, onScreen, SEED, seedOf, windowOf, type Box, type Hop, type Path, type Spot,
} from './zoomFlight';
import { paintOf, SquareSheet, type Paint } from './zoomSquares';

/** `slot`: a card with no element of its own (a virtual row not drawn, a card behind «show more»). `part`: a piece that travels as it is. `box`: a version, which grows like a card and whose squares travel on their own. */
type Kind = 'card' | 'square' | 'slot' | 'part' | 'box' | 'tile';

interface Form extends Spot {
  kind: Kind;
  el: HTMLElement;
  /** Where the element itself is laid out; `box` is what is seen of it, smaller while it flies. */
  laid: Box;
  radius: number;
  /** Taken before the change: React may already have rewritten the element when it is needed. */
  copy?: HTMLElement;
  look: string;
  /** A square's colours, for the sheet. */
  paint?: Paint;
  /** How much of the smaller form still covers it (an interrupted flight). */
  cover?: number;
  /** Where its title begins, from the card's own corner, and how wide its first letters are. */
  title?: Title;
  /** Where its content was, off its place (an interrupted flight). */
  lean?: string;
}
interface Title { x: number; y: number; type: number }
type Forms = Map<string, Form>;

/** `look`: it travels as a square, whatever it grows into. */
interface Item { path: Path; cover: HTMLElement | null; body?: HTMLElement; look?: string; paint?: Paint }
interface Flight { items: Map<string, Item>; animations: Animation[]; clock: Animation; layers: HTMLElement[] }
/** `fold`: something opened or closed in its place, so its cards stay in their container. */
interface Pending { anchor: string | null; was: number; before: Forms | null; shell: Shell | null; old: Flight | null; fold: boolean }
interface Shell { root: HTMLElement; frames: Map<string, HTMLElement>; scrolls: [HTMLElement, number, number][]; columns: string }

/** On the row, while its real cards wait for their copies (index.css). `NEW`: a card nothing flies into shows by itself. */
const FLYING = 'data-zoom-flying', NEW = 'data-zoom-new', TITLE = 'data-zoom-title';
const NODES = '[data-task-card],[data-zoom-square],[data-zoom-slot],[data-zoom-head],[data-zoom-part],[data-zoom-box],[data-zoom-group]';
const HOLES = '[data-task-card],[data-zoom-slot],[data-zoom-squares],[data-zoom-box],[data-zoom-head],[data-zoom-part]';
const COLUMN = '[data-testid^="kanban-column-body-"]';
/** The scrollers inside the row: what cuts a card, and whose offset the shell has to repeat. */
const SCROLLERS = `${COLUMN},[data-testid="board-lane-columns-row"]`;
/** The side of the spot a card shrinks to when it goes behind «show more». */
const SPOT = 10;
/** Rows still to be drawn after the commit are waited for this many frames, then the flight starts anyway. */
const LATE_FRAMES = 3;

const boxOf = (el: Element): Box => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };

/** What a scroller really shows: what lies behind the bar and the heads that stand still is behind their glass. */
const viewOf = (el: HTMLElement, under = roomUnderBar(el)): Box => { const box = boxOf(el); return { ...box, top: box.top + under, height: Math.max(0, box.height - under) }; };

/** The same for a scroller inside the board's row. The room is inherited: a column of an open project reads the bar's too,
 *  far below it, and its first cards were left out of the flight. Only a scroller that starts behind the bar has it. */
const innerView = (el: HTMLElement): Box => viewOf(el, el.classList.contains('under-chrome-scroll') ? undefined : 0);

/** The start of a card's title: the middle of its first line, and how wide its first letters are. Two sizes of type,
 *  or two weights, then meet letter on letter. */
function titleOf(card: HTMLElement, laid: Box): Title | undefined {
  const text = card.querySelector(`[${TITLE}]`)?.lastChild;
  if (!text) return undefined;
  const range = document.createRange();
  range.selectNodeContents(text);
  if (text instanceof Text) range.setEnd(text, Math.min(12, text.length));
  const line = range.getClientRects()[0];
  return line && line.width > 0 ? { x: line.left - laid.left, y: line.top + line.height / 2 - laid.top, type: line.width } : undefined;
}

function keyOf(d: DOMStringMap): [string, Kind] | null {
  if (d.taskCard) return [`c:${d.taskCard}`, 'card'];
  if (d.zoomSquare) return [`c:${d.zoomSquare}`, 'square'];
  if (d.zoomSlot) return [`c:${d.zoomSlot}`, 'slot'];
  if (d.zoomHead) return [`h:${d.zoomHead}`, 'part'];
  if (d.zoomPart) return [`p:${d.zoomPart}`, 'part'];
  if (d.zoomBox) return [`b:${d.zoomBox}`, 'box'];
  if (d.zoomGroup) return [`t:${d.zoomGroup}`, 'tile'];
  return null;
}

/** Every form on the board now, with what cuts it. One pass of reads, nothing written in between. */
function collect(row: HTMLElement): Forms {
  const rowBox = viewOf(row);
  const clips = new Map<Element, Box>();
  const clipOf = (el: Element): Box => {
    const scroller = el.parentElement?.closest<HTMLElement>(SCROLLERS);
    if (!scroller || !row.contains(scroller)) return rowBox;
    let clip = clips.get(scroller);
    if (!clip) clips.set(scroller, clip = intersect(clipOf(scroller), innerView(scroller)));
    return clip;
  };
  const radii = new Map<Kind, number>();
  const radiusOf = (el: HTMLElement, kind: Kind): number => {
    if (kind === 'slot' || kind === 'part') return 0;
    let r = radii.get(kind);
    if (r === undefined) radii.set(kind, r = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0);
    return r;
  };
  const paints = new Map<string, Paint>();
  const paintFor = (el: HTMLElement): Paint => {
    let paint = paints.get(el.className);
    if (!paint) paints.set(el.className, paint = paintOf(getComputedStyle(el)));
    return paint;
  };
  const out: Forms = new Map();
  for (const el of row.querySelectorAll<HTMLElement>(NODES)) {
    const known = keyOf(el.dataset);
    if (!known || out.has(known[0])) continue;
    const laid = boxOf(el);
    if (laid.width === 0) continue;
    const clip = clipOf(el);
    out.set(known[0], { kind: known[1], el, laid, box: laid, clip, title: known[1] === 'card' && onScreen({ box: laid, clip }) ? titleOf(el, laid) : undefined, radius: radiusOf(el, known[1]), look: el.className, paint: known[1] === 'square' ? paintFor(el) : undefined });
  }
  // A card behind «show more» goes into the button: a spot at the start of it.
  for (const mark of row.querySelectorAll<HTMLElement>(`[${HOLDS_ATTR}]`)) {
    const holder = mark.parentElement!, box = boxOf(holder), clip = clipOf(holder);
    const spot = { left: box.left + SPOT, top: box.top + box.height / 2 - SPOT / 2, width: SPOT, height: SPOT };
    for (const id of HELD.get(mark) ?? []) if (!out.has(`c:${id}`)) out.set(`c:${id}`, { kind: 'slot', el: mark, laid: spot, box: spot, clip, radius: 0, look: '' });
  }
  return out;
}

/** A row in view is still an empty place: its column has not drawn it yet. */
function hasLateRows(row: HTMLElement): boolean {
  const rowBox = viewOf(row);
  return [...row.querySelectorAll<HTMLElement>('[data-zoom-slot]')].some((el) => {
    const column = el.closest<HTMLElement>(COLUMN);
    return onScreen({ box: boxOf(el), clip: column ? intersect(rowBox, innerView(column)) : rowBox });
  });
}

const NAMES = ['id', 'data-testid', 'data-task-card', 'data-square', 'data-zoom-square', 'data-zoom-head', 'data-zoom-part', 'data-zoom-box', 'data-zoom-group', NEW];

/** A copy a person sees and nothing else finds: no id, no test id, no card id, out of the accessibility tree. */
function copyOf(el: HTMLElement, deep = true): HTMLElement {
  const copy = el.cloneNode(deep) as HTMLElement;
  // The squares of a version fly by themselves; the ones drawn somewhere else too have only this copy.
  if (deep) for (const n of copy.querySelectorAll<HTMLElement>('[data-zoom-square]')) n.style.visibility = 'hidden';
  for (const name of NAMES) copy.removeAttribute(name);
  if (deep) for (const n of copy.querySelectorAll<HTMLElement>('[id],[data-testid],[data-square]')) for (const name of NAMES) n.removeAttribute(name);
  return copy;
}

/** The row without its cards: each one leaves a hole of its size, so what is around them stays where it was. */
function shellOf(row: HTMLElement, forms: Forms): Shell {
  const frames = new Map<string, HTMLElement>(), scrolls: Shell['scrolls'] = [];
  const known = new Map([...forms.values()].map((f) => [f.el, f.laid]));
  const walk = (el: HTMLElement): HTMLElement => {
    if (el !== row && el.matches(HOLES)) {
      const box = known.get(el) ?? boxOf(el), hole = document.createElement('span');
      hole.className = 'block shrink-0';
      hole.style.width = `${box.width}px`;
      hole.style.height = `${box.height}px`;
      return hole;
    }
    const copy = el.cloneNode(false) as HTMLElement;
    for (const name of NAMES) copy.removeAttribute(name);
    if (el === row || el.matches(SCROLLERS)) scrolls.push([copy, el.scrollTop, el.scrollLeft]);
    const group = el.dataset.zoomGroup;
    for (const child of el.childNodes) {
      const next = child instanceof HTMLElement ? walk(child) : child.cloneNode(true);
      if (group && child instanceof HTMLElement && child.dataset.zoomFrame !== undefined) frames.set(`t:${group}`, next as HTMLElement);
      copy.append(next);
    }
    return copy;
  };
  const root = walk(row);
  root.style.opacity = getComputedStyle(row).opacity;
  root.style.scrollBehavior = 'auto';
  return { root, frames, scrolls, columns: columnsOf(row) };
}

/** Which columns the row draws: the same ones before and after means only the cards changed. */
const columnsOf = (row: HTMLElement): string => [...row.querySelectorAll<HTMLElement>(COLUMN)].map((el) => el.dataset.testid).join();

function place(el: HTMLElement, box: Box, origin: Box): void {
  Object.assign(el.style, {
    position: 'absolute', left: `${box.left - origin.left}px`, top: `${box.top - origin.top}px`,
    width: `${box.width}px`, height: `${box.height}px`, margin: '0', transition: 'none',
  });
}

function layer(at: Box, area: Box, z: number): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('data-zoom-layer', '');
  place(el, at, area);
  Object.assign(el.style, { overflow: 'hidden', pointerEvents: 'none', zIndex: String(z) });
  return el;
}

/** How far a flight is, easing included. */
const progressOf = (flight: Flight): number => flight.clock.effect?.getComputedTiming().progress ?? 1;

const shift = (from: Box, to: Box): string => `translate(${from.left - to.left}px, ${from.top - to.top}px)`;

/** A page that draws no frame at all (just covered, no display) does not leave the board under its copies. */
const SHOWN_AT_MOST = 400;

/**
 * The flight begins once its first picture is on the screen. An animation
 * started in the task that builds the page takes that task's time: WebKit counts
 * from the last frame it drew, and drawing hundreds of new layers is one more
 * long frame. Half of the flight was over before anything moved, or all of it.
 */
function startWhenShown(animations: readonly Animation[], current: () => boolean): void {
  for (const a of animations) a.pause();
  let begun = false;
  const begin = () => {
    if (begun || !current()) return;
    begun = true;
    for (const a of animations) a.play();
  };
  requestAnimationFrame(() => requestAnimationFrame(begin));
  setTimeout(begin, SHOWN_AT_MOST);
}

export interface ZoomFlight {
  /** Call it right before the state change. `anchor`: the project that must stay where it is; null = the one being read. */
  capture: (anchor: string | null) => void;
  /** Makes a change that folds or unfolds something, with its cards travelling. */
  fold: (change: () => void) => void;
  /** True from the capture to the landing: the board's own card motion stays out of it. */
  busy: RefObject<boolean>;
}

/** The copy of one form, laid where the form is, in a wrapper that can move and be cut. */
function copyIn(front: HTMLElement, form: Form, origin: Box, key: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.setAttribute('data-zoom-copy', key.slice(2));
  place(wrap, form.laid, origin);
  wrap.style.transformOrigin = 'top left';
  const body = form.copy ?? copyOf(form.el);
  Object.assign(body.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', margin: '0', transition: 'none' });
  wrap.append(body);
  front.append(wrap);
  return wrap;
}

/** `stop` names what the board draws (view, stop, open project): the flight starts on the commit that changes it. */
export function useZoomFlight(rowRef: RefObject<HTMLElement | null>, stop: string): ZoomFlight {
  const busy = useRef(false);
  const pending = useRef<Pending | null>(null);
  const flight = useRef<Flight | null>(null);
  const settling = useRef(0);
  /** Empty room added at the two ends so the anchor could stay still; a scroll eats it. */
  const room = useRef({ above: 0, below: 0 });

  const drop = useCallback((done: Flight | null) => {
    if (!done) return;
    for (const a of done.animations) { a.onfinish = null; a.oncancel = null; a.cancel(); }
    for (const l of done.layers) l.remove();
  }, []);

  const land = useCallback(() => {
    cancelAnimationFrame(settling.current);
    drop(flight.current);
    flight.current = null;
    const waiting = pending.current;
    pending.current = null;
    drop(waiting?.old ?? null);
    const row = rowRef.current;
    if (row) {
      row.removeAttribute(FLYING);
      for (const el of row.querySelectorAll(`[${NEW}]`)) el.removeAttribute(NEW);
      Object.assign(row.style, { opacity: '', position: '', zIndex: '' });
    }
    busy.current = false;
    setFlying(false);
  }, [drop, rowRef]);

  const setRoom = useCallback((row: HTMLElement, above: number, below: number) => {
    room.current = { above, below };
    row.style.paddingTop = '';
    row.style.paddingBottom = '';
    if (above === 0 && below === 0) return;
    const style = getComputedStyle(row);
    if (above > 0) row.style.paddingTop = `${parseFloat(style.paddingTop) + above}px`;
    if (below > 0) row.style.paddingBottom = `${parseFloat(style.paddingBottom) + below}px`;
  }, []);

  const keepAnchor = useCallback((row: HTMLElement, p: Pending) => {
    setRoom(row, 0, 0);
    const head = p.anchor === null ? null : row.querySelector<HTMLElement>(`[data-zoom-head="${CSS.escape(p.anchor)}"]`);
    if (!head) return;
    const next = anchorScroll({ was: p.was, now: head.getBoundingClientRect().top, scrollTop: row.scrollTop, maxScroll: row.scrollHeight - row.clientHeight });
    if (next.above > 0 || next.below > 0) {
      // A page shorter than its window has to be filled first, or the room below adds nothing to scroll.
      const end = (row.lastElementChild?.getBoundingClientRect().bottom ?? 0) - row.getBoundingClientRect().top + row.scrollTop + parseFloat(getComputedStyle(row).paddingBottom);
      setRoom(row, Math.round(next.above), next.below > 0 ? Math.ceil(next.below + Math.max(0, row.clientHeight - end)) : 0);
    }
    row.scrollTop = next.scrollTop;
  }, [setRoom]);

  const capture = useCallback((anchor: string | null) => {
    const row = rowRef.current;
    if (!row) return;
    // The new layout has not been shown yet: what is on the screen is still the first picture.
    if (pending.current) {
      cancelAnimationFrame(settling.current);
      if (anchor !== null) pending.current.anchor = anchor;
      return;
    }
    const now = flight.current;
    const forms = collect(row);
    const rowBox = viewOf(row);
    if (now) {
      const t = progressOf(now);
      const covers = new Map([...now.items].flatMap(([key, item]) => (item.cover ? [[key, parseFloat(getComputedStyle(item.cover).opacity)] as const] : [])));
      for (const a of now.animations) a.pause();
      for (const [key, item] of now.items) {
        const form = forms.get(key);
        if (!form) continue;
        form.box = along(item.path, t);
        // Still a square on its way: that is what the next flight starts from.
        if (item.look && form.box.width <= SEED * 2.5) Object.assign(form, { kind: 'square', look: item.look, paint: item.paint });
        form.clip = rowBox;
        form.cover = covers.get(key);
        if (item.body) form.lean = getComputedStyle(item.body).transform;
      }
    }
    // No project named: the one being read, if the page is scrolled at all.
    const reading = row.scrollTop > 4 ? [...forms].find(([key, h]) => key.startsWith('h:') && h.box.top >= rowBox.top)?.[0].slice(2) ?? null : null;
    const at = anchor ?? reading;
    const head = at === null ? undefined : forms.get(`h:${at}`);
    const p: Pending = { anchor: head ? at : null, was: head ? Math.max(head.box.top, rowBox.top + 8) : 0, before: null, shell: null, old: now, fold: false };
    pending.current = p;
    busy.current = true;
    setFlying(true);
    if (prefersReducedMotion() || pageIsHidden()) return;
    for (const form of forms.values()) if ((form.kind === 'card' || form.kind === 'part' || form.kind === 'box') && onScreen(form)) form.copy = copyOf(form.el);
    p.before = forms;
    p.shell = shellOf(row, forms);
  }, [rowRef]);

  const play = useCallback((row: HTMLElement, p: Pending) => {
    const area = boxOf(row.parentElement!), rowBox = viewOf(row);
    const before = p.before!, shell = p.shell!, after = collect(row);
    const columns = columnsOf(row), steady = shell.columns !== '' && shell.columns === columns;
    const hop: Hop | null = steady || p.fold || row.querySelector('[data-zoom-group][data-open]') ? null : columns !== '' ? 'open' : shell.columns !== '' ? 'close' : 'level';
    const [leaves, lands] = HOP_TRAVEL[hop ?? 'level'];
    const back = layer(rowBox, area, 0), front = layer(rowBox, area, 2);
    const sheet = new SquareSheet();
    /** A square that goes from one place to the other between the two moments of `travel`. */
    const glide = (form: Form, from: Box, to: Box, seen: [number, number], [leaving, landing]: readonly [number, number]) => {
      sheet.add(form.paint!, [[0, from, seen[0]], [leaving, from, seen[0]], [landing, to, seen[1]], [1, to, seen[1]]]);
    };
    const items = new Map<string, Item>(), jobs: [HTMLElement, Keyframe[], number?][] = [], fresh: HTMLElement[] = [];
    const run = (el: HTMLElement, frames: Keyframe[]) => { jobs.push([el, frames]); };
    /** The copies that move whole, by the way they move. */
    const alike = new Map<string, { frames: Keyframe[]; wraps: HTMLElement[] }>();
    const together = (wrap: HTMLElement, frames: Keyframe[]) => {
      const key = JSON.stringify(frames), group = alike.get(key);
      if (group) group.wraps.push(wrap);
      else alike.set(key, { frames, wraps: [wrap] });
    };
    /** A copy that moves whole, with no change of size. */
    const slide = (key: string, form: Form, from: Box, to: Box, seen: [number, number]) => {
      const wrap = copyIn(front, form, rowBox, key);
      together(wrap, [{ transform: shift(from, form.laid), opacity: seen[0] }, { transform: shift(to, form.laid), opacity: seen[1] }]);
    };

    /** What stays behind fades where it stands; in a hop before anything passes over it. */
    const leave = (key: string, form: Form) => {
      const wrap = copyIn(front, form, rowBox, key), transform = shift(form.box, form.laid);
      together(wrap, hop ? [{ transform, opacity: 1 }, { transform, opacity: 0, offset: 0.3 }, { transform, opacity: 0 }] : [{ transform, opacity: 1 }, { transform, opacity: 0 }]);
    };
    /** One square on its own path; `ends`: how much of it is seen where it leaves and where it lands. */
    const fleck = (paint: Paint, path: Path, ends: [number, number], opened: boolean) => {
      sheet.add(paint, path.map(([offset, at]) => [offset, at, offset === 1 && opened ? 0 : offset <= leaves ? ends[0] : ends[1]] as const));
    };
    /** A card in a hop: its square goes, and the card opens or closes where it belongs. */
    const hopCard = (id: string, a: Form, b: Form, seen: [number, number]): boolean => {
      const square = a.kind === 'square' ? a : b.kind === 'square' ? b : null;
      if (square === null || hop === null) return false;
      const { look, paint } = square;
      const from = b.kind === 'square' ? b.box : seedOf(b.laid), to = a.kind === 'square' ? a.box : seedOf(a.laid);
      const path = hopPath(hop, from, to), opens = a.kind === 'card' && seen[1] === 1;
      if (b.kind === 'card' && b.copy && seen[0] === 1) {
        // Before its square, so the square is drawn over it.
        const wrap = copyIn(front, b, rowBox, `c:${id}`), shut = windowOf(b.laid, intersect(from, b.clip), 0);
        run(wrap, [{ clipPath: windowOf(b.laid, intersect(b.box, b.clip), b.radius), opacity: 1 }, { clipPath: shut, opacity: 1, offset: leaves }, { clipPath: shut, opacity: 0, offset: leaves + 0.01 }, { clipPath: shut, opacity: 0 }]);
      }
      fleck(paint!, path, seen, opens);
      items.set(`c:${id}`, { path: opens ? [...path.slice(0, -1), [1, a.box]] : path, cover: null, look, paint });
      if (opens) {
        // The real card, not a copy: it does not move, it is only uncovered.
        fresh.push(a.el);
        const shut = windowOf(a.laid, intersect(to, a.clip), 0);
        run(a.el, [{ clipPath: shut, opacity: 0 }, { clipPath: shut, opacity: 0, offset: lands - 0.01 }, { clipPath: shut, opacity: 1, offset: lands }, { clipPath: windowOf(a.laid, a.laid, a.radius), opacity: 1 }]);
      }
      return true;
    };

    for (const [key, a] of after) {
      const b = before.get(key);
      const seenAfter = onScreen(a);
      if (!b) {
        // It comes from nowhere: it shows with the row, by itself. For a tile that is its frame.
        const el = a.kind === 'tile' ? a.el.querySelector<HTMLElement>(':scope > [data-zoom-frame]') : a.el;
        if (seenAfter && el) fresh.push(el);
        continue;
      }
      const seenBefore = onScreen(b);
      if (!seenBefore && !seenAfter) continue;
      const from = b.box, to = a.box;
      const item: Item = { path: [[0, from], [1, to]], cover: null };

      if (a.kind === 'tile') {
        // A lane of the grouped columns has no frame: the tile's one fades as it gets there.
        const drawn = a.el.querySelector<HTMLElement>(':scope > [data-zoom-frame]'), was = shell.frames.get(key);
        const model = drawn ?? was;
        if (!model) continue;
        const frame = copyOf(model, false);
        place(frame, to, rowBox);
        back.append(frame);
        // Only a tile that opens or closes changes size, and only that one is laid out again at every frame.
        const size = Math.abs(from.width - to.width) + Math.abs(from.height - to.height) < 1 ? () => ({}) : (box: Box) => ({ width: `${box.width}px`, height: `${box.height}px` });
        run(frame, [{ transform: shift(from, to), ...size(from), opacity: was ? 1 : 0 }, { transform: 'none', ...size(to), opacity: drawn ? 1 : 0 }]);
        items.set(key, item);
        continue;
      }

      // Behind «show more» a card has no form of its own: it fades at that end. So does one that leaves the view.
      const held = (f: Form) => f.kind === 'slot' && f.el.hasAttribute(HOLDS_ATTR);
      const seen: [number, number] = [seenBefore && !held(b) ? 1 : 0, seenAfter && !held(a) ? 1 : 0];
      if (hop && (a.kind === 'part' || a.kind === 'box')) {
        // Words do not cross the board: a name, a version goes where it was and comes where it is.
        if (seenAfter) fresh.push(a.el);
        if (seenBefore && b.copy) leave(key, b);
        continue;
      }
      if (hop && a.kind !== b.kind && hopCard(key.slice(2), a, b, seen)) continue;
      if (a.kind === 'square' && b.kind === 'square') {
        glide(a, from, to, seen, [leaves, lands]);
        if (hop) item.path = hopPath(hop, from, to);
        items.set(key, item);
        continue;
      }
      const mounted = (f: Form) => f.kind !== 'slot' && (f.kind === 'square' || f === a || !!f.copy);
      // A form out of view is not worth copying (or is not on the page at all): the one in view travels alone.
      let form = !seenAfter ? b : !seenBefore ? a : areaOf(a.laid) >= areaOf(b.laid) ? a : b;
      if (!mounted(form)) form = form === a ? b : a;
      if (!mounted(form)) continue;
      const other = form === a ? b : a;
      items.set(key, item);
      if (a.kind === 'part' || !seenBefore || !seenAfter) { slide(key, form, from, to, seen); continue; }
      const wrap = copyIn(front, form, rowBox, key);
      run(wrap, [{ ...frameOf(form.laid, from, b.radius, b.clip), opacity: seen[0] }, { ...frameOf(form.laid, to, a.radius, a.clip), opacity: seen[1] }]);
      if (other.kind === 'slot') continue;
      // The smaller form on top: the square's colour over the whole copy, a row as itself in the corner.
      const square = other.kind === 'square';
      const [big, small] = square ? [] : [form.title, other.title];
      const cover = square ? document.createElement('span') : other.copy ?? copyOf(other.el);
      if (square) cover.className = other.look;
      Object.assign(cover.style, {
        position: 'absolute', left: '0', top: '0', margin: '0', transition: 'none', borderRadius: square ? '0' : '',
        width: square ? '100%' : `${other.laid.width}px`, height: square ? '100%' : `${other.laid.height}px`,
      });
      if (big && small) {
        // One title the whole way. The content starts with its title where the small one is, at the small one's size, and
        // settles while the card grows; the small form rides on it, so letter stays on letter while one fades into the other.
        const k = small.type / big.type, body = document.createElement('div'), ground = document.createElement('span');
        const tight = `matrix(${k}, 0, 0, ${k}, ${small.x - k * big.x}, ${small.y - k * big.y})`, loose = 'matrix(1, 0, 0, 1, 0, 0)';
        ground.className = form.look;
        Object.assign(ground.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', margin: '0', transition: 'none' });
        Object.assign((wrap.firstElementChild as HTMLElement).style, { background: 'none', borderColor: 'transparent', boxShadow: 'none' });
        Object.assign(cover.style, { borderColor: 'transparent', boxShadow: 'none', transformOrigin: '0 0', transform: `translate(${big.x - small.x / k}px, ${big.y - small.y / k}px) scale(${1 / k})` });
        Object.assign(body.style, { position: 'absolute', inset: '0', transformOrigin: '0 0' });
        body.append(...wrap.childNodes, cover);
        wrap.append(ground, body);
        run(body, form === a ? [{ transform: b.lean ?? tight }, { transform: loose }] : [{ transform: b.lean ?? loose }, { transform: tight }]);
        item.body = body;
      } else wrap.append(cover);
      item.cover = cover;
      run(cover, form === a
        ? [{ opacity: b.cover ?? 1 }, { opacity: 0, offset: 0.4 }, { opacity: 0 }]
        : [{ opacity: b.cover ?? 0 }, { opacity: b.cover ?? 0, offset: 0.62 }, { opacity: 1, offset: 0.78 }, { opacity: 1 }]);
    }
    // What was in view and is nowhere now leaves by fading where it stands.
    for (const [key, b] of before) {
      if (b.kind === 'tile' || after.has(key) || !onScreen(b) || (b.kind !== 'square' && !b.copy)) continue;
      if (b.kind === 'square') glide(b, b.box, b.box, [1, 0], [0, 1]);
      else leave(key, b);
    }

    // From here on the page is written, never read.
    // Those that move exactly alike are one layer with one animation: in a hop, all that stays behind.
    for (const { frames, wraps } of alike.values()) {
      let moved = wraps[0]!;
      if (wraps.length > 1) {
        // No size of its own: the layer is as large as what it holds, not as the board.
        moved = document.createElement('div');
        Object.assign(moved.style, { position: 'absolute', left: '0', top: '0' });
        wraps[0]!.before(moved);
        moved.append(...wraps);
      }
      run(moved, frames);
    }
    for (const el of fresh) el.setAttribute(NEW, '');
    for (const key of items.keys()) shell.frames.get(key)?.style.setProperty('visibility', 'hidden');
    drop(p.old);
    p.old = null;
    // The shell is the whole row, its room under the bar included; the flight is cut on what is seen of it.
    place(shell.root, boxOf(row), area);
    // Last on the front layer: the squares are drawn over the cards that open and close.
    sheet.mount(front, rowBox);
    // The same columns before and after: the old shell stays under the new one until it is whole, so nothing standing still blinks.
    Object.assign(shell.root.style, { pointerEvents: 'none', zIndex: steady ? '0' : '2', visibility: 'visible' });
    for (const [name, value] of [['aria-hidden', 'true'], ['data-zoom-layer', '']] as const) shell.root.setAttribute(name, value);
    shell.root.removeAttribute(FLYING);
    shell.root.inert = true;
    row.before(back);
    row.after(shell.root, front);
    for (const [el, top, left] of shell.scrolls) { if (top) el.scrollTop = top; if (left) el.scrollLeft = left; }
    row.setAttribute(FLYING, '');
    Object.assign(row.style, { opacity: '', position: 'relative', zIndex: '1' });
    const old = Number(shell.root.style.opacity || 1);
    // In a hop the two grounds never show through each other: one is gone, then the other comes, its names once the squares are home.
    const gone = hop === 'close' ? [leaves, leaves + 0.2] : [0, 0.3], comes = hop === 'open' ? [0.45, lands + 0.1] : [lands - 0.06, 1];
    const whole: number = hop ? MOTION.base * 2 : MOTION.slow;
    jobs.push([shell.root, hop ? [{ opacity: old }, { opacity: old, offset: gone[0] }, { opacity: 0, offset: gone[1] }, { opacity: 0 }]
      : steady ? [{ opacity: old }, { opacity: old, offset: 0.5 }, { opacity: 0 }] : [{ opacity: old }, { opacity: 0 }], hop || steady ? whole : MOTION.base]);
    const fly = (el: HTMLElement, frames: Keyframe[], duration: number = whole) => animateEl(el, frames, { duration, easing: EASE.standard, fill: 'both' });
    const clock = fly(row, hop ? [{ opacity: 0 }, { opacity: 0, offset: comes[0] }, { opacity: 1, offset: comes[1] }, ...(comes[1]! < 1 ? [{ opacity: 1 }] : [])]
      : [{ opacity: 0 }, { opacity: 1, offset: steady ? 0.5 : 1 }, { opacity: 1 }]);
    const layers = [back, front, shell.root];
    pending.current = null;
    if (!clock) { for (const l of layers) l.remove(); land(); return; }
    const animations = [clock, ...jobs.flatMap(([el, frames, duration]) => fly(el, frames, duration) ?? [])];
    const flying: Flight = { items, animations, clock, layers };
    flight.current = flying;
    clock.onfinish = land;
    clock.oncancel = land;
    startWhenShown(animations, () => flight.current === flying);
    const follow = () => {
      if (flight.current !== flying) { sheet.release(); return; }
      sheet.draw(progressOf(flying));
      requestAnimationFrame(follow);
    };
    requestAnimationFrame(follow);
  }, [drop, land]);

  const launch = useCallback(() => {
    const row = rowRef.current, p = pending.current;
    if (!row || !p) return;
    if (!p.before) {
      keepAnchor(row, p);
      land();
      return;
    }
    let frames = 0;
    const settle = () => {
      if (pending.current !== p) return;
      keepAnchor(row, p);
      // The columns learn of the new offset from a scroll event, which comes a frame later: tell them now.
      flushSync(() => { row.dispatchEvent(new Event('scroll')); });
      if (hasLateRows(row) && ++frames <= LATE_FRAMES) {
        settling.current = requestAnimationFrame(settle);
        return;
      }
      play(row, p);
    };
    settle();
  }, [rowRef, keepAnchor, land, play]);

  const fold = useCallback((change: () => void) => {
    capture(null);
    if (pending.current) pending.current.fold = true;
    flushSync(change);
    launch();
  }, [capture, launch]);

  useLayoutEffect(() => {
    const row = rowRef.current, p = pending.current;
    if (!row || !p) {
      // Another view took the place of the columns, or their stop changed without a capture.
      if (flight.current || p) land();
      return;
    }
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Opening from the keyboard moves the tile in the page, and a moved node loses the focus.
    if (p.anchor !== null && focused && !focused.isConnected) row.querySelector<HTMLElement>(`[data-zoom-head="${CSS.escape(p.anchor)}"]`)?.focus({ preventScroll: true });
    // After the rows have measured themselves (their own layout effects), still before the paint.
    queueMicrotask(launch);
  }, [rowRef, stop, land, launch]);

  // The person takes over: the flight ends where it was going, and the empty room goes as it is scrolled.
  useEffect(() => {
    const row = rowRef.current;
    const area = row?.parentElement;
    if (!row || !area) return;
    const end = (e: Event) => { if (flight.current && !(e instanceof WheelEvent && e.ctrlKey)) land(); };
    const eat = () => {
      const { above, below } = room.current;
      if (busy.current || (above === 0 && below === 0)) return;
      const taken = Math.min(above, row.scrollTop);
      const spare = row.scrollHeight - row.clientHeight - row.scrollTop;
      const less = Math.min(below, Math.max(0, spare));
      if (taken < 1 && less < 1) return;
      const top = row.scrollTop - taken;
      setRoom(row, above - taken, below - less);
      row.scrollTop = top;
    };
    area.addEventListener('wheel', end, { passive: true });
    area.addEventListener('touchmove', end, { passive: true });
    window.addEventListener('resize', end);
    row.addEventListener('scroll', eat, { passive: true });
    return () => {
      area.removeEventListener('wheel', end);
      area.removeEventListener('touchmove', end);
      window.removeEventListener('resize', end);
      row.removeEventListener('scroll', eat);
    };
  }, [rowRef, stop, land, setRoom]);
  useEffect(() => land, [land]);

  return { capture, fold, busy };
}
