import type { ChatMessage } from '../../types';
import type { ToolCall } from '../../../../shared/types';
import { sayCall, type Tr } from '../../lib/doing';

/** What a live turn is doing right now, in words (`lib/doing.ts`), or null while no tool runs. */
export function runningToolLabel(msg: Pick<ChatMessage, 'blocks' | 'toolCalls'>, tr: Tr): string | null {
  const calls: ToolCall[] = [];
  for (const b of msg.blocks ?? []) if (b.kind === 'tool') calls.push(b.toolCall);
  if (calls.length === 0) calls.push(...(msg.toolCalls ?? []));
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i]!;
    // Not `pending`: that call is queued or still being written, and its own row says so.
    if (call.status === 'running') return sayCall(tr, call.name, call.args);
  }
  return null;
}
