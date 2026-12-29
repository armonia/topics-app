/**
 * What the window looks like a moment after a person answers an open question.
 *
 * On 28/12 the chat went black after an answer, more than once: the person scrolled, nothing came back, and they
 * reloaded the window. The log held the answer and the reload and nothing about what was on screen in between, and
 * long chats answered on the same engine never went blank in a test. One line per answer says which it was: rows
 * scrolled out of the view, a list without rows, a page moved under the window, or a page that is fine under a
 * native view that covers it.
 */
import { ANCHOR_SLACK_PROPERTY } from '../components/Chat/transcriptDisclosure';
import { tracePaneAttach } from './paneAttachTrace';

/** Long enough for the question to go and the message to be drawn; the reloads of 28/12 came after 4 s or more. */
const LOOK_AFTER_MS = 1_500;

const round = (r: DOMRect) => [r.left, r.top, r.width, r.height].map(Math.round);

/** The measures of one pane, as plain numbers for a log line. */
export function describeChatView(pane: HTMLElement | null): Record<string, unknown> {
  if (!pane?.isConnected) return { pane: 'gone', root: document.getElementById('root')?.childElementCount ?? 0 };
  const box = pane.getBoundingClientRect();
  const moved: string[] = [];
  for (let e = pane.parentElement; e; e = e.parentElement) {
    if (e.scrollTop || e.scrollLeft) moved.push(`${e.tagName}.${e.className}`.slice(0, 40) + `:${Math.round(e.scrollTop)},${Math.round(e.scrollLeft)}`);
  }
  const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 3);
  const seen = { pane: round(box), window: [window.innerWidth, window.innerHeight], moved, at: at?.closest('[data-testid]')?.getAttribute('data-testid') ?? at?.tagName ?? null };
  const list = pane.querySelector<HTMLElement>('[data-testid="chat-message-list"]');
  if (!list) return { ...seen, list: 'none' };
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
  };
}

export function traceViewAfterAnswer(contextId: string, pane: () => HTMLElement | null): void {
  setTimeout(() => tracePaneAttach('view after answer', { contextId, ...describeChatView(pane()) }), LOOK_AFTER_MS);
}
