import type { ChatMessage } from '../../types';

/** Room the dock takes above the composer, for what floats at the same edge (the scroll-to-bottom button). */
export const LIVE_TURN_DOCK_CLEARANCE_PX = 34;
/**
 * The live assistant row of the running turn: the last `partial` assistant
 * row among the trailing ones, the one whose numbers the turn writes.
 */
export function liveAssistantRow(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant') return m.partial ? m : undefined;
  }
  return undefined;
}
