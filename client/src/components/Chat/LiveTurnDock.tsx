import { aboveChatNotice } from '../../lib/selectionStyles';
import { useLayoutEffect, useState, type RefObject } from 'react';
import type { ChatMessage, WSMessage } from '../../types';
import { isAwaitingHuman } from '../../../../shared/types';
import { TurnActivityIndicator } from '../MessageParts';
import { useT } from '../../hooks/useT';
import { runningToolLabel } from './runningToolLabel';
import { liveAssistantRow } from './liveTurnRow';

/**
 * What already shows the turn's status in the transcript: the live row under
 * its last bubble (MessageBubble), or the loader the list draws before the
 * turn has a row of its own. The dock's own loader is not one of them.
 */
const LIVE_ROW_SELECTOR = '[data-testid="message-meta-row"][data-live="true"], [data-turn-loader="true"]';
const DOCK_TEST_ID = 'live-turn-dock';
/** How often the dock re-reads where the live row is, besides every scroll. */
const RECHECK_MS = 400;

/** When the turn began: its live row (the bubble's own clock), or else the last user row, which opened it. */
function turnStart(messages: readonly ChatMessage[], live: ChatMessage | undefined): number | undefined {
  const at = live ?? [...messages].reverse().find((m) => m.role === 'user');
  const t = at ? Date.parse(at.timestamp) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

/**
 * Is the live row on screen, inside the part of the transcript the composer
 * does not cover? False when the turn has no live row at all (between two
 * steps, after a steer or a sub-agent's report as the last row).
 */
function liveRowInView(container: HTMLElement, bottomInset: number): boolean {
  const box = container.getBoundingClientRect();
  for (const row of container.querySelectorAll(LIVE_ROW_SELECTOR)) {
    if (row.closest(`[data-testid="${DOCK_TEST_ID}"]`)) continue;
    const r = row.getBoundingClientRect();
    if (r.bottom > box.top && r.top < box.bottom - bottomInset) return true;
  }
  return false;
}

/**
 * THE STATUS OF A RUNNING TURN IS ALWAYS IN SIGHT (CHAT-LIVEBAR-01), the way
 * a terminal agent keeps its status line above the prompt.
 *
 * The live row (elapsed time, tokens, speed) sits under the turn's last
 * bubble, and that is where it stays when the reader is there. But it scrolls
 * away with the transcript, and between two steps of a turn, or under a row
 * the machine wrote, the last bubble is not the live one, so the row was gone
 * and only the hover row of a finished message was left. While the turn runs
 * and that row is not on screen, this dock draws the same line just above the
 * composer. It is laid over the transcript, never in the flow: showing and
 * hiding it moves nothing (chat-turn-end-still).
 */
export function LiveTurnDock({
  messages,
  streaming,
  containerRef,
  bottomInset,
  sessionKey,
  topicId,
  provider,
  onMessage,
}: {
  messages: readonly ChatMessage[];
  streaming: boolean;
  containerRef: RefObject<HTMLElement | null>;
  bottomInset: number;
  sessionKey: string;
  topicId: string;
  provider?: string | null;
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
}) {
  const tr = useT();
  // Read before the first paint (layout effect): a live row in view never sees the dock flash.
  const [rowShown, setRowShown] = useState(false);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!streaming || !container) return;
    const check = () => setRowShown(liveRowInView(container, bottomInset));
    check();
    // Capture: the list scrolls inside its own scroller, below this container.
    container.addEventListener('scroll', check, { capture: true, passive: true });
    const timer = setInterval(check, RECHECK_MS);
    return () => {
      container.removeEventListener('scroll', check, { capture: true });
      clearInterval(timer);
    };
  }, [streaming, containerRef, bottomInset]);

  if (!streaming || rowShown) return null;
  const live = liveAssistantRow(messages);
  // Parked on a question the turn is not working: the question card is what to look at.
  const awaiting = !!live && (
    (live.blocks ?? []).some((b) => b.kind === 'tool' && isAwaitingHuman(b.toolCall.status))
    || (live.toolCalls ?? []).some((tc) => isAwaitingHuman(tc.status))
  );
  if (awaiting) return null;
  return (
    // A band across the whole column, opaque and of the pane's own colour (no box of its
    // own, no gap above the composer), sitting on the composer like a terminal's
    // status line on its prompt: the transcript scrolls under it whole, as it does under
    // the composer. A bare pill over the transcript hid the first words of the lines
    // passing behind it and left the rest of the line readable, which read as a glitch.
    <div
      data-testid={DOCK_TEST_ID}
      className="pointer-events-none absolute left-0 right-0 z-10 chat-measure"
      style={{ bottom: aboveChatNotice(bottomInset) }}
    >
      <div aria-hidden="true" className="h-3 bg-linear-to-t from-surface to-transparent" />
      <div data-testid="live-turn-dock-band" className="flex justify-start bg-surface px-4 pb-1.5">
      <div className="pointer-events-auto max-w-full overflow-x-auto scrollbar-none whitespace-nowrap rounded-md border border-app-border-light bg-elevated dark:bg-app-surface px-2 py-0.5 text-mini shadow-sm">
        <TurnActivityIndicator
          testId="live-turn-dock-indicator"
          since={turnStart(messages, live)}
          sessionKey={sessionKey}
          topicId={topicId}
          onMessage={onMessage}
          promptTokens={live?.usagePromptTokens}
          completionTokens={live?.usageCompletionTokens}
          costCents={live?.costCents}
          quotaPct={live?.quotaPct}
          provider={provider}
          cacheReadTokens={live?.cacheReadTokens}
          cacheCreationTokens={live?.cacheCreationTokens}
          cacheCreation1hTokens={live?.cacheCreation1hTokens}
          model={live?.model}
          runningTool={live ? runningToolLabel(live, tr) : null}
        />
      </div>
      </div>
    </div>
  );
}
