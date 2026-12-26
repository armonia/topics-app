/**
 * THE CALLS THAT WRITE TO ANOTHER SESSION, drawn as the messages they are:
 * `send_chat_message`, `send_to_agent`, `spawn_agent` and the CLI's
 * `SendMessage`. Same row as a message received (`SessionMessage.tsx`), with
 * «to» for «from»; what the call got back is the other side's answer.
 */
import { useContext, type ReactNode } from 'react';
import { useTerminalSessions } from '../../contexts/TopicsContext';
import type { ToolCall } from '../../types';
import { ReplyCallsContext } from './replyCallsContext';
import { SessionMessages } from './SessionMessage';
import { sendParty, sentEntries } from './sessionMessageEntry';
import { resolveToolDetail } from './toolDetail';
import { foregroundSpawnResult, spawnCardState, spawnRefusal, useSubagentResult } from './subagentResult';
import { isReplyCall } from './sessionRuns';
import { partyKey } from '../../../../shared/session-message';

interface SentProps { sessionKey?: string; messageId?: string }

function SpawnMessage({ tool, sessionKey, messageId }: SentProps & { tool: ToolCall }) {
  const terminals = useTerminalSessions();
  const detail = resolveToolDetail(tool);
  const agentId = detail.type === 'sub_agent' ? detail.agentId : undefined;
  // A background child reports in a row of its own; only its state is said here.
  const later = useSubagentResult(sessionKey, agentId);
  if (detail.type !== 'sub_agent') return null;
  const answered = foregroundSpawnResult(detail.result, agentId);
  const refusal = spawnRefusal(detail, tool.status === 'error', tool.error);
  const live = agentId ? terminals.find((s) => s.id === agentId) ?? null : null;
  const isRunning = tool.status === 'running' || tool.status === undefined;
  const state = spawnCardState({ live, result: later ?? answered, isRunning, refused: refusal !== null });
  return <SessionMessages entries={sentEntries(tool, { messageId, spawn: { state, refusal, result: answered, later } })} />;
}

export function SentMessages({ tools, sessionKey, messageId }: SentProps & { tools: readonly ToolCall[] }) {
  const answers = useContext(ReplyCallsContext);
  const rows: ReactNode[] = [];
  for (let i = 0; i < tools.length;) {
    const tool = tools[i]!;
    if (resolveToolDetail(tool).type === 'sub_agent') {
      rows.push(<SpawnMessage key={tool.id} tool={tool} sessionKey={sessionKey} messageId={messageId} />);
      i++;
      continue;
    }
    const peer = partyKey(sendParty(tool));
    let end = i + 1;
    while (peer !== null && end < tools.length && resolveToolDetail(tools[end]!).type !== 'sub_agent' && partyKey(sendParty(tools[end]!)) === peer) end++;
    rows.push(<SessionMessages key={tool.id} entries={tools.slice(i, end).flatMap((tc) => sentEntries(tc, { messageId, reply: isReplyCall(answers, tc.id) }))} />);
    i = end;
  }
  return <div data-testid="sent-messages" className="my-1 space-y-1">{rows}</div>;
}
