/**
 * The judge of a chat's right side (`chatColumn`), on the page: one reading of the chat for the panel and the window
 * together, and what the person last did with each. Kept out of the first load: both come with a chunk of their own.
 */
import { shareColumn, type PanelAsk, type PanelShare, type Room, type Span, type WindowAsk, type WindowShare } from './chatColumn';

type Part = 'window' | 'panel';
interface Asks { window?: () => Pick<WindowAsk, 'box' | 'bar'> | null; panel?: () => Pick<PanelAsk, 'box' | 'height'> | null }
interface Joined { read: () => void; leave: () => void }
interface Shares { window?: WindowShare; panel?: PanelShare }
interface Column {
  topicId: string;
  asks: Asks;
  shares: Shares;
  /** The question on screen, as a number. */
  question: number;
  read: () => void;
  later: () => void;
  listeners: Set<() => void>;
  stop: () => void;
}

/** What the person did last. `question`: the one on screen then, 0 for none; a question that comes after is never covered by it. */
interface Will { turn: number; how: 'opened' | 'placed'; question?: number }
const wills: Record<Part, Map<string, Will>> = { window: new Map(), panel: new Map() };
const columns = new Map<Element, Column>();
let turns = 0;

/** Said by whatever the person does to the window or the panel; null when it is closed. */
export function askedFor(part: Part, topicId: string, how: Will['how'] | null): void {
  if (how === null) wills[part].delete(topicId);
  else wills[part].set(topicId, { turn: ++turns, how });
  for (const c of columns.values()) if (c.topicId === topicId) c.later();
}

const numbers = new WeakMap<Element, number>();
let named = 0;
/** The card of a question is a new element for every question. */
function numberOf(card: Element | null): number {
  if (!card) return 0;
  if (!numbers.has(card)) numbers.set(card, ++named);
  return numbers.get(card)!;
}

function scrollerOf(el: Element, chat: Element): Element | null {
  for (let at = el.parentElement; at && at !== chat; at = at.parentElement) {
    if (at.scrollHeight > at.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  }
  return null;
}

function roomOf(chat: Element, deck: Element | null): Room {
  const origin = chat.getBoundingClientRect();
  const local = (el: Element | null | undefined): Span | undefined => {
    const r = el?.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0 ? { left: r.left - origin.left, right: r.right - origin.left, top: r.top - origin.top, bottom: r.bottom - origin.top } : undefined;
  };
  const field = chat.querySelector('[data-testid="chat-input-area"]');
  const form = local(field?.querySelector('form') ?? field);
  const centered = field?.getAttribute('data-composer-centered') === 'true';
  const row = local(field?.querySelector('[data-testid="chat-work-row"]'));
  const question = local(deck);
  const scroller = question && deck ? scrollerOf(deck, chat) : null;
  if (question && scroller) {
    const end = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    question.top -= end;
    question.bottom -= end;
  }
  return {
    width: origin.width,
    floor: form && !centered ? Math.min(form.top, row?.top ?? Infinity) - 8 : origin.height,
    question,
    line: local(chat.querySelector('[data-testid="my-prompt-line"]')),
    text: centered ? undefined : form,
  };
}

function open(chat: HTMLElement, topicId: string): Column {
  let waiting = 0;
  let watched: (Element | null)[] = [];
  const sizes = new ResizeObserver(() => column.later());
  const changes = new MutationObserver(() => column.later());
  const will = (part: Part) => {
    const w = wills[part].get(topicId);
    if (w) w.question ??= column.question;
    return w;
  };
  const column: Column = {
    topicId, asks: {}, shares: {}, question: 0, listeners: new Set(),
    later: () => { waiting ||= requestAnimationFrame(column.read); },
    read: () => {
      cancelAnimationFrame(waiting);
      waiting = 0;
      const deck = chat.querySelector('[data-testid="questions-deck"]');
      const now = [deck, chat.querySelector('[data-testid="chat-input-area"]')];
      if (now.some((el, i) => el !== watched[i])) {
        sizes.disconnect();
        watched = now;
        for (const el of [chat, ...now]) if (el) sizes.observe(el);
      }
      column.question = numberOf(deck?.querySelector('[data-testid="open-question"], [data-testid="deck-blocking-ask"]') ?? null);
      const [win, panel] = [column.asks.window?.() ?? null, column.asks.panel?.() ?? null];
      const [asked, opened] = [will('window'), will('panel')];
      const same = (w: Will | undefined) => w?.question === column.question;
      const next = shareColumn(
        roomOf(chat, deck),
        win && { ...win, turn: asked?.turn ?? 0, overText: asked?.how ?? 'no', overQuestion: asked && same(asked) ? asked.how : 'no' },
        panel && { ...panel, turn: opened?.turn ?? 0, overQuestion: same(opened) },
      );
      if (JSON.stringify(next) === JSON.stringify(column.shares)) return;
      column.shares = next;
      for (const tell of column.listeners) tell();
    },
    stop: () => { cancelAnimationFrame(waiting); sizes.disconnect(); changes.disconnect(); columns.delete(chat); },
  };
  changes.observe(chat, { childList: true, subtree: true });
  columns.set(chat, column);
  return column;
}

const moved = <T extends Span | { top: number; bottom: number }>(s: T, x: number, y: number): T => ({
  ...s, top: s.top + y, bottom: s.bottom + y, ...('left' in s ? { left: s.left + x, right: s.right + x } : null),
});

/**
 * Joins the column of a chat; `tell` runs when its shares change. Returns how to read again, and how to leave. `chat` is
 * the box the asker measures from: the window's may be the one around the panel's, and they still share one column.
 */
export function joinColumn(chat: HTMLElement, topicId: string, part: 'window', ask: NonNullable<Asks['window']>, tell: (share?: WindowShare) => void): Joined;
export function joinColumn(chat: HTMLElement, topicId: string, part: 'panel', ask: NonNullable<Asks['panel']>, tell: (share?: PanelShare) => void): Joined;
export function joinColumn(chat: HTMLElement, topicId: string, part: Part, ask: () => { box: Span } | null, tell: (share?: never) => void): Joined {
  const [root, column] = [...columns].find(([el, c]) => c.topicId === topicId && (el.contains(chat) || chat.contains(el))) ?? [chat, open(chat, topicId)];
  const offset = () => {
    const [mine, its] = [chat.getBoundingClientRect(), root.getBoundingClientRect()];
    return [mine.left - its.left, mine.top - its.top] as const;
  };
  const heard = () => {
    const [x, y] = offset();
    const { window: win, panel } = column.shares;
    const share = part === 'window' ? win && { ...win, box: moved(win.box, -x, -y) } : panel && moved(panel, -x, -y);
    tell(share as never);
  };
  column.asks[part] = (() => {
    const asked = ask();
    return asked && { ...asked, box: moved(asked.box, ...offset()) };
  }) as never;
  column.listeners.add(heard);
  column.read();
  heard();
  return {
    read: column.read,
    leave: () => {
      column.listeners.delete(heard);
      delete column.asks[part];
      if (column.listeners.size) column.read(); else column.stop();
    },
  };
}
