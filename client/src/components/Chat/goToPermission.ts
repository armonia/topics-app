/**
 * «Answer» on a chat stopped on a permission: the request is a row of the
 * conversation, and the list draws only what is near the view, so it may not be
 * on the page yet.
 */
import type { ChatMessage } from '../../types';
import { requestScrollToMessage } from '../../state/scrollToMessage';

/** How long a jump may take to draw the row before the press gives up. */
const DRAWN_WITHIN_MS = 3_000;
const REQUEST = '[role="group"][data-testid^="tool-permission-"]';

/** The last message whose tool waits for a permission, or null. */
export function permissionMessageId(messages: readonly ChatMessage[] | undefined): string | null {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages![i]!;
    const tools = [...(m.toolCalls ?? []), ...(m.blocks ?? []).flatMap((b) => (b.kind === 'tool' ? [b.toolCall] : []))];
    if (tools.some((t) => t.status === 'awaiting_permission')) return m.id;
  }
  return null;
}

/** Brings the request in view with the focus on it. False: no permission is waiting here. */
export function goToPermission(pane: HTMLElement | null, topicId: string, messages: readonly ChatMessage[] | undefined): boolean {
  const messageId = permissionMessageId(messages);
  if (!pane || !messageId) return false;
  const drawn = () => [...pane.querySelectorAll<HTMLElement>(REQUEST)].at(-1);
  const land = (request: HTMLElement) => {
    request.scrollIntoView({ block: 'center' });
    // The question, never one of its buttons: the next Enter must not grant anything.
    request.tabIndex = -1;
    request.focus({ preventScroll: true });
  };
  const here = drawn();
  if (here) { land(here); return true; }
  requestScrollToMessage(topicId, messageId);
  const until = performance.now() + DRAWN_WITHIN_MS;
  const look = () => {
    const request = drawn();
    if (request) land(request);
    else if (performance.now() < until) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
  return true;
}
