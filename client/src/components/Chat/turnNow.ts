import type { ChatMessage } from '../../types';
import { isAwaitingHuman, type ToolCall } from '../../../../shared/types';
import type { Tr } from '../../lib/doing';
import { runningToolLabel } from './runningToolLabel';

/** The running turn as the panel over the field tells it (CHAT-WORK-02). */
export interface TurnNow {
  /** When it began, from its own row or from the message that opened it. */
  since?: number;
  /** Stopped on a question only the person can answer. */
  asks: boolean;
  /** What it is doing, as a sentence. */
  doing: string;
  /** A tool is running: the sentence is the tool's. */
  tool: boolean;
  /** The row whose numbers the turn writes; none until the first one lands. */
  live?: ChatMessage;
}

/** The last `partial` assistant row: the one the running turn writes. */
export function liveAssistantRow(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant') return m.partial ? m : undefined;
  }
  return undefined;
}

function callsOf(msg: ChatMessage): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const b of msg.blocks ?? []) if (b.kind === 'tool') calls.push(b.toolCall);
  return calls.length ? calls : [...(msg.toolCalls ?? [])];
}

export function turnNow(messages: readonly ChatMessage[], tr: Tr): TurnNow {
  const live = liveAssistantRow(messages);
  const from = live ?? messages.findLast((m) => m.role === 'user');
  const at = from ? Date.parse(from.timestamp) : NaN;
  const calls = live ? callsOf(live) : [];
  const tool = live ? runningToolLabel(live, tr) : null;
  const writes = live?.blocks?.length ? live.blocks.at(-1)!.kind === 'text' : !!live?.content;
  return {
    ...(Number.isFinite(at) ? { since: at } : {}),
    ...(live ? { live } : {}),
    asks: calls.some((c) => isAwaitingHuman(c.status)),
    doing: tool ?? tr(writes ? 'chat.now.writes' : 'chat.now.thinks'),
    tool: tool !== null,
  };
}
