export interface TaskSessionPeek {
  state: string;
  since: string | null;
  lines: string[];
  tool: string | null;
  tokens: number | null;
  costCents: number | null;
}

export function selectTaskSessionPeek(
  task: { assignedTopicId: string | null; dispatchState: string | null; inProgressAt?: string | null; agentTokens?: number | null; agentCostCents?: number | null },
  messages: readonly { content: string; timestamp: string | null }[],
  tool?: string | null,
  stream?: { content: string; startedAt: string } | null,
): TaskSessionPeek | null {
  if (!task.assignedTopicId) return null;
  const latest = messages.at(-1) ?? null;
  const content = stream?.content ?? latest?.content ?? '';
  return {
    state: task.dispatchState ?? 'unknown',
    since: stream?.startedAt ?? task.inProgressAt ?? latest?.timestamp ?? null,
    lines: lastMessageLines(content),
    tool: tool ?? null,
    tokens: task.agentTokens || null,
    costCents: task.agentCostCents || null,
  };
}

export function lastMessageLines(content: string, limit = 3): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-Math.max(0, limit))
    .map((line) => line.slice(0, 240));
}

/** The part of the peek only the machine running the card knows: `doing` in its run report. */
export type TaskSessionDoing = Pick<TaskSessionPeek, 'tool' | 'lines' | 'since'>;

/** `doing` as it came over the wire, cut like the local peek; undefined when the sender says nothing. */
export function readTaskSessionDoing(raw: unknown): TaskSessionDoing | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const d = raw as Record<string, unknown>;
  const lines = Array.isArray(d.lines) ? d.lines.filter((l): l is string => typeof l === 'string') : [];
  return {
    tool: typeof d.tool === 'string' && d.tool ? d.tool.slice(0, 240) : null,
    lines: lastMessageLines(lines.join('\n')),
    since: typeof d.since === 'string' && d.since ? d.since : null,
  };
}

/** The peek of a card running elsewhere: same shape, state and spend from the card held here. */
export function remoteSessionPeek(
  task: { dispatchState: string | null; inProgressAt?: string | null; agentTokens?: number | null; agentCostCents?: number | null },
  raw: unknown,
): TaskSessionPeek | null {
  const doing = readTaskSessionDoing(raw);
  if (!doing) return null;
  return selectTaskSessionPeek(
    // There is no chat here: the id only says there is a session to speak of.
    { ...task, assignedTopicId: 'remote', inProgressAt: doing.since ?? task.inProgressAt },
    [{ content: doing.lines.join('\n'), timestamp: null }],
    doing.tool,
  );
}
