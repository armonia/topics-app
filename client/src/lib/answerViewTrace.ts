/**
 * What the window looks like a moment after a person answers a question.
 *
 * On 28/12 the chat went black after an answer, more than once: the person scrolled, nothing came back, and they
 * reloaded the window. The log held the answer and the reload and nothing about what was on screen in between, and
 * long chats answered on the same engine never went blank in a test. These lines say which it was: rows scrolled out
 * of the view, a list without rows, a page moved under the window, or a page that is fine under something that covers it.
 *
 * The server cuts the fields of a line at 600 characters: they are compact, and the one that can grow comes last.
 * Only measures and names of parts of the page, never what a message says.
 */
import { ANCHOR_SLACK_PROPERTY } from '../components/Chat/transcriptDisclosure';
import { tracePaneAttach } from './paneAttachTrace';
import { nativeViewsAskedOnScreen } from './shell/nativeBrowserViews';

/** Long enough for the question to go and the message to be drawn; the reloads of 28/12 came after 4 s or more. */
const LOOK_AFTER_MS = 1_500;
/** Again, for a view that empties later or never recovers. */
const LOOK_AGAIN_MS = 6_000;
/** Longest name of a part of the page in a line, and how many native views over the chat it lists. */
const NAME_CHARS = 20;
const MAX_NATIVE = 2;

const round = (r: DOMRect) => [r.left, r.top, r.width, r.height].map(Math.round);
const drawn = (r: DOMRect) => r.width > 0 && r.height > 0;
const overlap = ([x, y, w, h]: number[], b: DOMRect) => w! > 0 && h! > 0 && x! < b.right && x! + w! > b.left && y! < b.bottom && y! + h! > b.top;
const heightOf = (e: Element | null) => (e ? Math.round(e.getBoundingClientRect().height) : null);

/** What answers at nine points of the pane: three rows of digits, each the place of a name in `ids`. */
function gridOf(box: DOMRect): { grid: string; ids: string[] } {
  const ids: string[] = [];
  const cell = (x: number, y: number) => {
    const at = document.elementFromPoint(box.left + (box.width * x) / 6, box.top + (box.height * y) / 6);
    if (!at) return '-';
    const name = (at.closest('[data-testid]')?.getAttribute('data-testid') ?? at.tagName).slice(0, NAME_CHARS);
    if (!ids.includes(name)) ids.push(name);
    return ids.indexOf(name);
  };
  return { grid: [1, 3, 5].map((y) => [1, 3, 5].map((x) => cell(x, y)).join('')).join('/'), ids };
}

/** The browser over this chat: its window with mode and place, a window put away, a native slot drawn outside any window. */
function coverOf(pane: HTMLElement, box: DOMRect): string[] {
  const over = (selector: string) => [...document.querySelectorAll(selector)].filter((e) => overlap(round(e.getBoundingClientRect()), box));
  const place = (name: string, e: Element) => `${name} ${round(e.getBoundingClientRect())}`;
  const windows = over('[data-testid="topic-browser-window"]').map((e) => place(e.getAttribute('data-mode') ?? 'window', e));
  const orphans = over('[data-testid="browser-native-placeholder"]')
    .filter((e) => !e.closest('[data-testid="topic-browser-window"]')).map((e) => place('placeholder without window', e));
  // The way back in is drawn only while this chat's window is hidden; it hangs from the root that owns the window.
  const chat = `[data-chat-topic-id="${pane.getAttribute('data-chat-topic-id')}"]`;
  const hidden = document.querySelector(`${chat} > [data-browser-reopen]`) ? ['hidden'] : [];
  return [...windows, ...hidden, ...orphans];
}

/** The measures of one pane, as plain numbers for a log line. */
export function describeChatView(pane: HTMLElement | null): Record<string, unknown> {
  if (!pane?.isConnected) return { pane: 'gone', root: document.getElementById('root')?.childElementCount ?? 0 };
  const box = pane.getBoundingClientRect();
  const moved: string[] = [];
  for (let e = pane.parentElement; e; e = e.parentElement) {
    if (e.scrollTop || e.scrollLeft) moved.push(`${e.tagName}.${e.className}`.slice(0, 40) + `:${Math.round(e.scrollTop)},${Math.round(e.scrollLeft)}`);
  }
  const seen = {
    pane: round(box),
    window: [window.innerWidth, window.innerHeight],
    ...gridOf(box),
    cover: coverOf(pane, box),
    native: nativeViewsAskedOnScreen().filter((r) => overlap(r, box)).slice(0, MAX_NATIVE),
    strips: heightOf(pane.querySelector('[data-testid="chat-end-strips"]')),
    input: heightOf(pane.querySelector('[data-testid="chat-input-area"]')),
  };
  const list = pane.querySelector<HTMLElement>('[data-testid="chat-message-list"]');
  if (!list) return { ...seen, list: 'none', moved };
  const view = list.getBoundingClientRect();
  const rows = [...(list.querySelector('[data-testid="virtuoso-item-list"]')?.children ?? [])].map((r) => r.getBoundingClientRect());
  return {
    ...seen,
    list: round(view),
    visibility: getComputedStyle(list).visibility,
    scroll: [list.scrollTop, list.scrollHeight, list.clientHeight].map(Math.round),
    slack: list.style.getPropertyValue(ANCHOR_SLACK_PROPERTY) || '0',
    rows: rows.length,
    rowsInView: rows.filter((r) => r.height > 0 && r.bottom > view.top && r.top < view.bottom).length,
    lastRowEnds: rows.length ? Math.round(rows[rows.length - 1]!.bottom - view.top) : null,
    moved,
  };
}

/** The work panel and its sheet carry the chat's id so links opened there belong to it; neither is the chat. */
const WORK_SURFACES = ['chat-work-panel', 'chat-work-sheet'];

/** The pane of a chat: the innermost root on screen, or one kept without a box. */
function paneOf(topicId: string): { pane: HTMLElement | null; onScreen: boolean } {
  const all = typeof document === 'undefined' ? [] : [...document.querySelectorAll<HTMLElement>(`[data-chat-topic-id="${topicId}"]`)]
    .filter((e) => !WORK_SURFACES.some((name) => e.closest(`[data-testid="${name}"]`)));
  const shown = all.filter((e) => drawn(e.getBoundingClientRect()));
  return { pane: shown.at(-1) ?? all.at(-1) ?? null, onScreen: shown.length > 0 };
}

/** Two looks at the chat just answered, from its deck or from the bell. A chat that is not on screen has no view to look at. */
export function traceViewAfterAnswer(topicId: string): void {
  if (!paneOf(topicId).onScreen) return;
  const look = (ms: number) => tracePaneAttach('view after answer', { contextId: topicId, ms, ...describeChatView(paneOf(topicId).pane) });
  setTimeout(() => look(LOOK_AFTER_MS), LOOK_AFTER_MS);
  setTimeout(() => { if (paneOf(topicId).onScreen) look(LOOK_AGAIN_MS); }, LOOK_AGAIN_MS);
}
