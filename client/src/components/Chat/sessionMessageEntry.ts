/**
 * EVERY MESSAGE BETWEEN SESSIONS, AS ONE SHAPE (CHAT-AGENTMSG-03).
 *
 * A row another session wrote, a sub-agent's result, an automation's notice, a
 * call that writes to another session, a comment an agent signed on a card:
 * each becomes entries here, and `SessionMessage.tsx` is the one component that
 * draws them. Who is at the other end comes from structured fields only (the
 * row's route, the result's own id, the call's arguments, the comment's
 * signature); what cannot be known is said, never read out of the words.
 */
import type { ChatMessage, ContentBlock, SubagentResultCard, ToolCall } from '../../types';
import { isAwaitingHuman, type MessageParty } from '../../../../shared/types';
import type { TaskComment } from '../../../../shared/board';
import { bridgeOutcome, cardOutcomes, partyKey, receivedSessionMessage, UNKNOWN_PARTY, type SessionMessageWhat } from '../../../../shared/session-message';
import { stripAnsi } from '../../lib/stripAnsi';
import { resolveToolDetail } from './toolDetail';
import { subagentResultOf } from './machineRow';
import type { SpawnCardState } from './subagentResult';

/** Ink and glyph of a status, by what it means for the reader. */
export type SessionMessageTone = 'live' | 'ok' | 'wait' | 'danger' | 'muted';

export interface SessionMessageStatus {
  tone: SessionMessageTone;
  /** i18n key, or the words themselves when they come from outside. */
  key: string;
  vars?: Record<string, string | number>;
}

export interface SessionMessageEntry {
  /** Stable across re-reads of the chat: what is open stays open. */
  key: string;
  direction: 'from' | 'to';
  party: MessageParty;
  what: SessionMessageWhat;
  text: string;
  /** Epoch ms or ISO time. */
  at?: string | number;
  /** The row of the other chat this one left from. */
  peerMessageId?: string;
  /** What a call sent, to find the row it became in the other chat. */
  sent?: { text: string; messageId?: string; at?: number };
  status?: SessionMessageStatus;
  /** i18n key of the words that say what the text is, when it is not what it seems. */
  lead?: string;
  /** Why it did not end well, in words. */
  reason?: SubagentResultCard['reason'];
  /** What went wrong with the send itself. */
  error?: string;
  /** Profile, model and branch of a sub-agent. */
  facts?: { agentType?: string; model?: string; branch?: string };
  /** The text on this device is only its beginning: the whole one is read on opening. */
  cut?: { messageId: string; toolCallId: string };
  media?: readonly string[];
  /** Shown whole, with nothing to open: words addressed to the person reading. */
  whole?: true;
}

const resultStatus = (r: SubagentResultCard): SessionMessageStatus | undefined => {
  if (r.status === 'completed') return r.text.trim() ? undefined : { tone: 'muted', key: 'chat.subagent.noOutput' };
  const tone = r.status === 'stopped' ? 'muted' : r.status === 'undelivered' ? 'wait' : 'danger';
  return { tone, key: `chat.subagent.status.${r.status}` };
};

/** One ended turn of a sub-agent. */
export function resultEntry(r: SubagentResultCard, rowKey: string, at?: string | number): SessionMessageEntry {
  const status = resultStatus(r);
  return {
    key: `${rowKey}:${r.agentId}:${r.turn}`,
    direction: 'from',
    party: { kind: 'subagent', id: r.agentId, name: r.name },
    what: 'result',
    text: r.text.trim(),
    // Only a completed turn's text is the child's answer.
    ...(r.status !== 'completed' && r.text.trim() ? { lead: 'chat.subagent.lastSeen' } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(status ? { status } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.agentType || r.model || r.branch
      ? { facts: { ...(r.agentType ? { agentType: r.agentType } : {}), ...(r.model ? { model: r.model } : {}), ...(r.branch ? { branch: r.branch } : {}) } } : {}),
  };
}

type Row = Pick<ChatMessage, 'id' | 'role' | 'content' | 'blocks' | 'timestamp' | 'media'>;

/** The messages between sessions a whole row is, or null when it is anything else. */
export function receivedEntries(msg: Pick<Row, 'id' | 'content' | 'blocks'> & Partial<Row>): SessionMessageEntry[] | null {
  const results = subagentResultOf(msg.blocks);
  if (results) return results.shown ? null : results.results.map((r) => resultEntry(r, msg.id, msg.timestamp));
  const cards = msg.blocks?.flatMap((b) => (b.kind === 'dispatched-envelope' ? b.cards ?? [] : []));
  const outcomes = cards?.length ? cardOutcomes(msg.content, cards) : null;
  // One row per card: an outcome says which card it is of.
  if (outcomes) {
    return outcomes.map((o, i) => ({
      key: i ? `${msg.id}:${i}` : msg.id, direction: 'from', party: o.card, what: 'result', text: o.text, ...(msg.timestamp ? { at: msg.timestamp } : {}),
    }));
  }
  const got = receivedSessionMessage(msg.blocks);
  if (!got) return null;
  return [{
    key: msg.id,
    direction: 'from',
    party: got.from,
    what: got.what,
    text: msg.content,
    ...(msg.timestamp ? { at: msg.timestamp } : {}),
    ...(got.route?.sourceMessageId ? { peerMessageId: got.route.sourceMessageId } : {}),
    ...(msg.media?.length ? { media: msg.media } : {}),
  }];
}

/**
 * A call that writes to another session, to be drawn as a message. Not while
 * it waits for a person: its permission is what the row is for then.
 */
export function isSessionSend(tc: ToolCall): boolean {
  if (isAwaitingHuman(tc.status) || tc.userResponse) return false;
  const d = resolveToolDetail(tc);
  return d.type === 'agent_message' || (d.type === 'sub_agent' && d.via === 'spawn_agent');
}

/** Whether an answer holds messages between sessions, which take the whole width of the chat as the received ones do. */
export function holdsSessionMessage(msg: Pick<ChatMessage, 'blocks' | 'toolCalls'>): boolean {
  if (msg.blocks?.length) return msg.blocks.some((b) => (b.kind === 'woken' && b.source !== 'command') || (b.kind === 'tool' && isSessionSend(b.toolCall)));
  return !!msg.toolCalls?.some(isSessionSend);
}

/** Who a call writes to, from its arguments. */
export function sendParty(tc: ToolCall): MessageParty {
  const d = resolveToolDetail(tc);
  if (d.type === 'sub_agent') return { kind: 'subagent', id: d.agentId ?? null, name: d.name ?? null };
  if (d.type !== 'agent_message' || !d.to) return UNKNOWN_PARTY;
  if (d.via === 'send_chat_message') return { kind: 'chat', id: d.to, name: null, topicId: d.to };
  if (d.via === 'send_to_agent') return { kind: 'subagent', id: d.to, name: null };
  // The CLI's own team: its members have a name and no chat of Topics.
  return { kind: 'subagent', id: null, name: d.to };
}

/** The message a call sent and, when the call waited for it, the answer it got. */
export function sentEntries(tc: ToolCall, ctx: {
  messageId?: string;
  at?: string | number;
  /** Peers whose message opened this turn: writing back to them is a reply. */
  answers?: readonly string[];
  spawn?: { state: SpawnCardState; refusal: string | null; result: SubagentResultCard | null; later?: SubagentResultCard | null };
}): SessionMessageEntry[] {
  const d = resolveToolDetail(tc);
  const party = sendParty(tc);
  const peer = partyKey(party);
  const failed = tc.status === 'error';
  const live = !failed && (tc.status === 'running' || tc.status === 'pending');
  // The page ships the beginning of a long text, and says of which one.
  const cutOf = (...fields: string[]) => (ctx.messageId && fields.some((f) => tc.cutFields?.includes(f)) ? { cut: { messageId: ctx.messageId, toolCallId: tc.id } } : {});
  const text = d.type === 'agent_message' ? d.message ?? d.summary ?? ''
    : d.type === 'sub_agent' && typeof tc.args?.prompt === 'string' ? tc.args.prompt : d.type === 'sub_agent' ? d.description ?? '' : '';
  const base = {
    key: `call:${tc.id}`, direction: 'to' as const, party,
    what: (peer !== null && ctx.answers?.includes(peer) ? 'reply' : 'request') as SessionMessageWhat,
    at: tc.startedAt ?? ctx.at,
    sent: { text, ...(ctx.messageId ? { messageId: ctx.messageId } : {}), ...(tc.startedAt ? { at: tc.startedAt } : {}) },
  };
  if (d.type === 'sub_agent') {
    const spawn = ctx.spawn;
    // The model the child really ran, once a result says it.
    const outcome = spawn?.later ?? spawn?.result;
    const model = outcome?.model ?? d.model;
    const facts = { ...(d.subAgentType ? { agentType: d.subAgentType } : {}), ...(model ? { model } : {}) };
    return [
      {
        ...base, text, facts, ...cutOf('prompt'),
        // «Finished» would be false of a child its task never reached.
        ...(spawn ? { status: (spawn.state === 'finished' && outcome && resultStatus(outcome)) || SPAWN_STATUS[spawn.state] } : {}),
        ...(spawn?.refusal ? { error: spawn.refusal } : failed ? { error: tc.error ?? d.result ?? '' } : {}),
      },
      // An envelope that is closed holds the child's whole text: only what follows it was cut.
      ...(spawn?.result ? [{ ...resultEntry(spawn.result, `call:${tc.id}`, tc.endedAt), ...(d.result?.includes('\n</subagent-result>') ? {} : cutOf('result')) }] : []),
    ];
  }
  if (d.type !== 'agent_message') return [];
  const back = !failed && !live ? d.result?.trim() : undefined;
  const instead = back && d.via ? bridgeOutcome(back) : null;
  const answer = d.via === 'send_chat_message' && !instead ? back : undefined;
  return [
    {
      ...base, text, ...cutOf('message'),
      ...(instead ? { status: { tone: BRIDGE_TONE[instead], key: `sessionMessage.${instead}` } } : {}),
      ...(live ? { status: { tone: 'live' as const, key: 'sessionMessage.sending' } } : {}),
      ...(failed ? { status: { tone: 'danger' as const, key: 'sessionMessage.notSent' }, error: tc.error ?? d.result ?? '' } : {}),
    },
    ...(answer
      ? [{ ...base, key: `call:${tc.id}:answer`, direction: 'from' as const, what: 'reply' as const, text: answer, at: tc.endedAt, ...cutOf('result') }] : []),
  ];
}

const BRIDGE_TONE = { held: 'wait', waiting: 'wait', notSent: 'danger', silent: 'muted' } as const;

const SPAWN_STATUS: Record<SpawnCardState, SessionMessageStatus> = {
  starting: { tone: 'live', key: 'chat.subagent.phase.starting' },
  'waiting-prompt': { tone: 'wait', key: 'chat.subagent.phase.waiting-prompt' },
  working: { tone: 'live', key: 'chat.subagent.phase.working' },
  finished: { tone: 'ok', key: 'chat.subagent.phase.finished' },
  ended: { tone: 'muted', key: 'chat.subagent.phase.ended' },
  refused: { tone: 'danger', key: 'chat.subagent.phase.refused' },
};

export type WakeBlock = Extract<ContentBlock, { kind: 'woken' }>;

/** What woke a chat by itself (a watch's event, background work), as the notice of an automation. */
export function wakeEntry(woken: WakeBlock, key: string, words: { background: string; arrived: string }): SessionMessageEntry {
  const text = woken.text ? stripAnsi(woken.text) : '';
  const watch = woken.source === 'monitor';
  return {
    key, direction: 'from', what: 'notice',
    party: { kind: 'automation', id: null, name: watch ? woken.label ?? null : woken.source === 'task' ? words.background : null },
    text: text || (watch ? '' : woken.label ?? words.arrived),
    ...(woken.end ? { status: { tone: 'muted', key: 'sessionMessage.watchEnded', vars: { how: woken.end } } } : {}),
  };
}

/** A comment an agent signed on a card. A note between agents is short; one meant for the person is whole. */
export function commentEntry(comment: Pick<TaskComment, 'id' | 'content' | 'createdAt' | 'sender' | 'agentNote' | 'messageId'>): SessionMessageEntry {
  return {
    key: `comment:${comment.id}`, direction: 'from', party: comment.sender ?? UNKNOWN_PARTY, what: 'request',
    text: comment.content, at: comment.createdAt,
    ...(comment.sender && comment.messageId ? { peerMessageId: comment.messageId } : {}),
    ...(comment.agentNote ? {} : { whole: true as const }),
  };
}

/**
 * The peer a whole item of the chat talks with, when messages with it are ALL
 * the item holds. Anything else in it (words, another tool, a cost to show)
 * and it has no peer: a run never hides what is not a message.
 */
export function soloPeer(msg: ChatMessage): string | null {
  if (msg.partial) return null;
  let peers: MessageParty[];
  if (msg.role === 'assistant' && !subagentResultOf(msg.blocks)) {
    if (msg.content?.trim() || msg.thinking || msg.latencyMs != null || msg.costCents != null) return null;
    const calls = msg.blocks?.length ? msg.blocks.map((b) => (b.kind === 'tool' ? b.toolCall : null)) : msg.toolCalls ?? [];
    // A spawn starts a session rather than talking to one, and its row follows the child live.
    if (!calls.length || !calls.every((tc) => !!tc && isSessionSend(tc) && resolveToolDetail(tc).type === 'agent_message')) return null;
    peers = calls.map((tc) => sendParty(tc!));
  } else {
    peers = (receivedEntries(msg) ?? []).map((e) => e.party);
  }
  const [first, ...rest] = peers.map(partyKey);
  return first && rest.every((k) => k === first) ? first : null;
}
