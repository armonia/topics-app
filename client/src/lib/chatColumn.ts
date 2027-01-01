/**
 * WHO GETS THE RIGHT SIDE OF A CHAT (CHAT-WORK-01, TOPIC-BROWSER-01). The work panel and the small window of the chat's
 * pages share it with the text and with a question that waits for the person. One judge gives both their places: two
 * that looked at each other ended one under the other, and the question under both.
 *
 * All boxes are in the chat's own coordinates.
 */
export interface Span { left: number; right: number; top: number; bottom: number }

/** What the person did last with a thing: nothing in this sitting, opened it, put it exactly there. */
type Asked = 'no' | 'opened' | 'placed';

export interface Room {
  width: number;
  /** The lowest a thing may reach: over the field's block. */
  floor: number;
  /** The deck where it lies with the chat at its end: the highest it gets, so nothing moves while the text scrolls. */
  question?: Span;
  /** The line of the message being answered, over the text. */
  line?: Span;
  /** The reading column, once there are words in it. */
  text?: Span;
}
export interface WindowAsk {
  box: Span;
  /** When it was last asked for, against the panel's. */
  turn: number;
  overQuestion: Asked;
  overText: Asked;
  /** Its pages are all on loan: it is its bar already. */
  bar?: boolean;
}
export interface PanelAsk {
  /** All the room its frame has. */
  box: Span;
  /** What it holds, head included. */
  height: number;
  turn: number;
  /** Opened by hand with this question on screen. */
  overQuestion: boolean;
}
export interface WindowShare { box: Span; folded: boolean }
export interface PanelShare { top: number; bottom: number; folded: boolean; /** No room for its head either. */ gone: boolean }

const GAP = 8;
/** The window folded to the row of its pages, and the panel to its head. */
export const WINDOW_BAR = 36;
const PANEL_HEAD = 36;
/** The least that is still a page, and still a panel: its head and two rows. */
const PAGE_WIDTH = 280;
const PAGE_HEIGHT = 200;
/** With the panel's head over it. */
const PAGE_LEAST = 140;
const PANEL_LEAST = 96;
const PANEL_ENOUGH = 200;
/** Under the line of the message being answered, which comes and goes as the text scrolls. */
const UNDER_LINE = 44;

const across = (a: Span, b: Span | undefined): b is Span => !!b && a.right > b.left && a.left < b.right;

/** The box no higher than `top` and no lower than `floor`, shorter when it must; null under `least`. */
function seat(box: Span, top: number, floor: number, least: number): Span | null {
  const height = Math.min(box.bottom - box.top, floor - top);
  if (height < least) return null;
  const at = Math.max(top, Math.min(box.bottom, floor) - height);
  return { ...box, top: at, bottom: at + height };
}

function besideText(box: Span, room: Room): Span | null {
  const [from, to] = [room.text!.right + GAP, room.width - GAP];
  if (to - from < Math.min(PAGE_WIDTH, box.right - box.left)) return null;
  const width = Math.min(box.right - box.left, to - from);
  const left = Math.min(Math.max(box.left, from), to - width);
  return { ...box, left, right: left + width };
}

function barOf(box: Span, room: Room): Span {
  const seated = across(box, room.text) ? UNDER_LINE : GAP;
  const top = Math.max(0, across(box, room.question) ? Math.min(seated, room.question.top - GAP - WINDOW_BAR) : seated);
  return { ...box, top, bottom: top + WINDOW_BAR };
}

/** The taller of the two stretches a window leaves of a column. */
function stretch(top: number, floor: number, box: Span | undefined): { top: number; bottom: number } {
  if (!box || box.bottom <= top || box.top >= floor) return { top, bottom: floor };
  const over = { top, bottom: box.top - GAP };
  const under = { top: box.bottom + GAP, bottom: floor };
  return over.bottom - over.top >= under.bottom - under.top ? over : under;
}

export function shareColumn(room: Room, win: WindowAsk | null, panel: PanelAsk | null): { window?: WindowShare; panel?: PanelShare } {
  let box = win?.box;
  let folded = false;
  let shut = false;
  const least = win && !win.bar ? Math.min(PAGE_HEIGHT, win.box.bottom - win.box.top) : WINDOW_BAR;
  let low = room.floor;
  if (win && box) {
    if (!win.bar && win.overText !== 'placed' && across(box, room.text)) {
      const beside = besideText(box, room);
      if (beside) box = beside;
      else folded = win.overText === 'no';
    }
    if (!folded && win.overQuestion !== 'placed' && across(box, room.question)) {
      const over = seat(box, 0, room.question.top - GAP, least);
      if (over) { box = over; low = room.question.top - GAP; }
      else if (win.overQuestion === 'no') folded = !win.bar;
    }
    if (folded) box = barOf(box, room);
  }
  if (!panel) return win && box ? { window: { box, folded } } : {};

  const free = panel.box;
  const top = Math.max(free.top, across(free, room.line) ? room.line.bottom + GAP : 0);
  const asks = across(free, room.question);
  const floor = asks ? Math.min(free.bottom, room.question!.top - GAP) : free.bottom;
  const inWay = () => (box && across(free, box) ? box : undefined);
  const need = Math.min(panel.height, PANEL_ENOUGH);
  const left = () => { const s = stretch(top, floor, inWay()); return s.bottom - s.top; };
  const panelLast = !!win && panel.turn >= win.turn;
  if (win && box && !folded && inWay() && left() < need && (win.overQuestion !== 'placed' || panel.turn > win.turn)) {
    // One over the other when both have enough; if not, the last one asked for is seen and the other keeps its head.
    const height = win.box.bottom - win.box.top;
    const atFloor = { ...box, top: low - height, bottom: low };
    const under = seat(atFloor, top + need + GAP, low, least);
    if (under && top + need <= floor) box = under;
    else if (panelLast) { folded = !win.bar; box = folded ? barOf(win.overText === 'no' ? win.box : box, room) : box; }
    else {
      shut = true;
      const fromHead = top + PANEL_HEAD + GAP;
      box = seat(atFloor, fromHead, low, PAGE_LEAST) ?? (win.overQuestion === 'no' ? null : seat(win.box, fromHead, room.floor, PAGE_LEAST)) ?? box;
    }
  }
  let at = shut ? { top, bottom: floor } : stretch(top, floor, inWay());
  if (!shut && at.bottom - at.top < Math.min(PANEL_LEAST, panel.height)) {
    const over = asks && panel.overQuestion ? stretch(top, free.bottom, inWay()) : at;
    if (over.bottom - over.top >= Math.min(PANEL_LEAST, panel.height)) at = over;
    else shut = true;
  }
  return {
    ...(win && box ? { window: { box, folded } } : null),
    panel: { ...at, folded: shut, gone: shut && at.bottom - at.top < PANEL_HEAD },
  };
}
