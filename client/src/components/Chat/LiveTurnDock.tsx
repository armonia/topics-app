import { useLayoutEffect, useState, type RefObject } from 'react';
import type { ChatMessage, WSMessage } from '../../types';
import { isAwaitingHuman } from '../../../../shared/types';
import { TurnActivityIndicator } from '../MessageParts';
import { runningToolLabel } from './runningToolLabel';
import { liveAssistantRow } from './liveTurnRow';

/** The selector of the live row a running turn draws under its last bubble (MessageBubble). */
const LIVE_ROW_SELECTOR = '[data-testid="message-meta-row"][data-live="true"]';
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
  const row = container.querySelector(LIVE_ROW_SELECTOR);
  if (!row) return false;
  const box = container.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  return r.bottom > box.top && r.top < box.bottom - bottomInset;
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
  onMessage,
}: {
  messages: readonly ChatMessage[];
  streaming: boolean;
  containerRef: RefObject<HTMLElement | null>;
  bottomInset: number;
  sessionKey: string;
  topicId: string;
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
}) {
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
    <div
      data-testid="live-turn-dock"
      className="pointer-events-none absolute left-4 right-4 z-10 flex justify-start"
      style={{ bottom: bottomInset + 6 }}
    >
      <div className="pointer-events-auto max-w-full overflow-x-auto scrollbar-none whitespace-nowrap rounded-md border border-app-border-light bg-elevated dark:bg-app-surface px-2 py-0.5 text-mini shadow-sm">
        <TurnActivityIndicator
          since={turnStart(messages, live)}
          sessionKey={sessionKey}
          topicId={topicId}
          onMessage={onMessage}
          promptTokens={live?.usagePromptTokens}
          completionTokens={live?.usageCompletionTokens}
          costCents={live?.costCents}
          cacheReadTokens={live?.cacheReadTokens}
          cacheCreationTokens={live?.cacheCreationTokens}
          cacheCreation1hTokens={live?.cacheCreation1hTokens}
          model={live?.model}
          runningTool={live ? runningToolLabel(live) : null}
        />
      </div>
    </div>
  );
}
