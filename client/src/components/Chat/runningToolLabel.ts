import type { ChatMessage } from '../../types';
import type { ToolCall } from '../../../../shared/types';
import { describeCommand } from '../../../../shared/command-phrase';

const MAX_TOOL_LABEL = 60;

/** `said`: the text is a sentence of its own, shown without the "Running:" prefix. */
export interface RunningTool { text: string; said: boolean }

const COMMAND_TOOLS = /(^|__)(bash|shell|exec|exec_command|terminal|run_command)$/i;

function labelOf(tc: ToolCall): RunningTool {
  const a = tc.args ?? {};
  const pick = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '');
  if (COMMAND_TOOLS.test(tc.name)) {
    // A stored row keeps the command in its detail, with `args` emptied.
    const shell = tc.detail?.type === 'shell' ? tc.detail : undefined;
    const said = describeCommand(pick('command') || pick('cmd') || shell?.command, pick('description') || shell?.description);
    if (said) return { text: said, said: true };
  }
  const detail = pick('command') || pick('description') || pick('file_path') || pick('path') || pick('pattern') || pick('url');
  const text = detail ? `${tc.name} ${detail.replace(/\s+/g, ' ').trim()}` : tc.name;
  return { text: text.length > MAX_TOOL_LABEL ? `${text.slice(0, MAX_TOOL_LABEL - 1)}…` : text, said: false };
}

/** The tool a live turn is running right now, as a short label, or null. */
export function runningToolLabel(msg: Pick<ChatMessage, 'blocks' | 'toolCalls'>): RunningTool | null {
  const calls: ToolCall[] = [];
  for (const b of msg.blocks ?? []) if (b.kind === 'tool') calls.push(b.toolCall);
  if (calls.length === 0) calls.push(...(msg.toolCalls ?? []));
  for (let i = calls.length - 1; i >= 0; i--) {
    const s = calls[i].status;
    // Not `pending`: that call is queued or still being written, and its own row says so.
    if (s === 'running') return labelOf(calls[i]);
  }
  return null;
}
