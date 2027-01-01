import '../../lib/chatWorkWords';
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

/** The question the turn is parked on, or undefined while it works. */
export const askedCall = (msg: ChatMessage): ToolCall | undefined => callsOf(msg).findLast((c) => isAwaitingHuman(c.status));

/** How long a turn parked on `asked` has worked: from its start to the question, less the answers it waited for before. */
export function workedUntil(msg: ChatMessage, asked: ToolCall): number | undefined {
  const from = Date.parse(msg.timestamp);
  if (asked.startedAt === undefined || !Number.isFinite(from)) return undefined;
  const waited = callsOf(msg).reduce((ms, c) => (c !== asked && c.userInputSchema && c.startedAt !== undefined && c.endedAt !== undefined ? ms + Math.max(0, c.endedAt - c.startedAt) : ms), 0);
  return Math.max(0, asked.startedAt - from - waited);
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
