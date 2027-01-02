/**
 * What the sub-agent card of a `spawn_agent` call shows (SUBAGENT-16), decided
 * here and drawn by `SentMessages.tsx`: the live state comes from the
 * terminal roster (the server reads it from the child's transcript, not from
 * its PTY bytes), the result from the chat's `subagent-result` rows.
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { ContentBlock, SubagentResultCard, ToolCallDetail } from '../../types';
import type { TerminalSessionInfo } from '../../types';
import { getSessionMessagesFromStore, subscribeSession } from '../../state/messageStore';
import { createIdCollector } from '../../state/settledIds';
import type { useT } from '../../hooks/useT';

/** The newest result of this child among the rows, or null. Returns the stored object: a stable identity. */
export function latestSubagentResult(
  messages: readonly { blocks?: readonly ContentBlock[] | null }[],
  agentId: string,
): SubagentResultCard | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const b of messages[i]!.blocks ?? []) {
      if (b.kind !== 'subagent-result') continue;
      for (let j = b.results.length - 1; j >= 0; j--) if (b.results[j]!.agentId === agentId) return b.results[j]!;
    }
  }
  return null;
}

const NO_IDS: readonly string[] = [];

/** The children whose result one row carries. */
function resultAgentIdsOf(message: { blocks?: readonly ContentBlock[] | null }): readonly string[] {
  if (!message.blocks?.length) return NO_IDS;
  return message.blocks.flatMap((b) => (b.kind === 'subagent-result' ? b.results.map((r) => r.agentId) : []));
}

/**
 * The children this chat already shows a result card for, kept live with its rows. The strip under
 * the chat leaves an ended child to that card: told twice, a stopped child was also «finished» (BGVIS-10).
 */
export function useSubagentResultIds(sessionKey: string | undefined): ReadonlySet<string> {
  const subscribe = useCallback(
    (onChange: () => void) => (sessionKey ? subscribeSession(sessionKey, onChange) : () => {}),
    [sessionKey],
  );
  // A primitive snapshot: no re-render while the ids hold. Taken on every streamed chunk, it reads the last row only.
  const snapshot = useMemo(() => {
    const collect = createIdCollector(resultAgentIdsOf);
    return () => (sessionKey ? [...collect(getSessionMessagesFromStore(sessionKey))].sort().join('\n') : '');
  }, [sessionKey]);
  const key = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => new Set(key ? key.split('\n') : []), [key]);
}

// Up to the end of the text when the page ships only its beginning (`cutFields`).
const ENVELOPE = /<subagent-result(.*)>\n([\s\S]*?)(?:\n<\/subagent-result>|$)/g;
/** The server writes `<` as `<\\` in the child's words (`neutralizeTags`): the card shows them as written. */
const restoreTags = (s: string) => s.replace(/<\\/g, '<');

/**
 * The result a foreground `spawn_agent` returned as its answer (SUBAGENT-13),
 * read back from the `<subagent-result>` envelope of that answer
 * (`server/services/subagent-wake.ts` `subagentWakeText`). That turn never
 * becomes a chat row, so the call's own answer is the only place the card can
 * find it. Null for a background spawn, a wait that handed over, or another child.
 */
export function foregroundSpawnResult(output: string | undefined, agentId: string | undefined): SubagentResultCard | null {
  // Every envelope names its child: none matches an undefined agentId.
  for (const m of output?.matchAll(ENVELOPE) ?? []) {
    const a: Record<string, string | undefined> = {};
    for (const [, k, v] of m[1]!.matchAll(/(\w+)="([^"]*)"/g)) a[k!] = restoreTags(v!);
    // The server writes the envelope, status included: the card draws an unknown one as a failure.
    if (a.agent_id !== agentId) continue;
    const body = restoreTags(m[2]!);
    return {
      agentId: agentId!, name: a.agent!, turn: +a.turn!,
      status: a.status as SubagentResultCard['status'], partial: a.partial === 'true',
      // Only a completed turn's body is the child's words; any other quotes the last line seen.
      text: a.status === 'completed'
        ? (body === '_(finished with no output)_' ? '' : body)
        : (body.match(/^>.*/gm) ?? []).join('\n').replace(/^> ?/gm, ''),
      ...(a.reason && { reason: { code: a.reason, detail: a.reason_detail, exitCode: a.exit_code ? Number(a.exit_code) : undefined } }),
      ...(a.branch && { branch: a.branch }),
    };
  }
  return null;
}

export type SpawnCardState = 'starting' | 'waiting-prompt' | 'working' | 'finished' | 'ended' | 'refused';

/**
 * A live child says its own phase. Gone from the roster, it has finished if a
 * result says so, and simply ended otherwise; before the roster lists it, a
 * call still running is starting. A call the server refused started nothing.
 */
export function spawnCardState(i: {
  live: Pick<TerminalSessionInfo, 'subAgentPhase'> | null;
  result: SubagentResultCard | null;
  isRunning: boolean;
  refused?: boolean;
}): SpawnCardState {
  if (i.live) return i.live.subAgentPhase ?? (i.result ? 'finished' : 'working');
  if (i.result) return 'finished';
  if (i.refused) return 'refused';
  return i.isRunning ? 'starting' : 'ended';
}

/** The spawn route's answer to a call it refused, as the MCP bridge words it (`scripts/lib/topics-http.ts`). */
const REFUSAL_ANSWER = /^HTTP (?:400|429): /;
/**
 * The spawn route's own refusal texts (`server/routes/terminal.ts`, its limits
 * in `server/lib/subagent-runtime.ts` and its launch in `subagent-launch.ts`),
 * for a row that keeps the text without the status line.
 */
const REFUSAL_TEXTS = [
  /^sub-agent depth limit \(\d+\) reached/,
  /^max \d+ live sub-agents per session$/,
  /^machine-wide limit of \d+ live sub-agents reached; /,
  /^board concurrency cap reached \(\d+\/\d+ live agents\)$/,
  /^unknown (?:model|effort|agent_type) "/,
];

/**
 * Why the server refused a `spawn_agent` (a limit, an unknown model or
 * profile), or null: the route answered 400 or 429, or the text is one of its
 * refusals. Any other failure without an agentId (a turn stopped mid-call, the
 * turn's end, a request that got no answer, a 502) is not a refusal and keeps
 * the generic error block. The card says a refusal as its own state, so the
 * row does not repeat it there.
 */
export function spawnRefusal(
  detail: Extract<ToolCallDetail, { type: 'sub_agent' }>,
  isError: boolean,
  error: string | undefined,
): string | null {
  if (!isError || detail.via !== 'spawn_agent' || detail.agentId) return null;
  const text = (detail.result || error || '').trim();
  if (REFUSAL_ANSWER.test(text)) return text.replace(REFUSAL_ANSWER, '').trim() || null;
  return REFUSAL_TEXTS.some((re) => re.test(text)) ? text : null;
}

/** The reason of a result in words, or null for a code this client does not know. */
export function reasonText(tr: ReturnType<typeof useT>, reason: SubagentResultCard['reason']): string | null {
  if (!reason) return null;
  const key = `chat.subagent.reason.${reason.code}`;
  const text = tr(key, { detail: reason.detail ?? '', code: String(reason.exitCode ?? '') });
  return text === key ? null : text;
}

/** The newest result of `agentId` in this chat, kept live with the chat's rows. */
export function useSubagentResult(sessionKey: string | undefined, agentId: string | undefined): SubagentResultCard | null {
  const subscribe = useCallback(
    (onChange: () => void) => (sessionKey ? subscribeSession(sessionKey, onChange) : () => {}),
    [sessionKey],
  );
  const snapshot = useCallback(
    () => (sessionKey && agentId ? latestSubagentResult(getSessionMessagesFromStore(sessionKey), agentId) : null),
    [sessionKey, agentId],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
