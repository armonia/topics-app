/**
 * WHO WROTE A MESSAGE BETWEEN SESSIONS, AND TO WHOM (CHAT-AGENTMSG-02).
 *
 * The sender comes from the request's session token (`session-token.ts`) or
 * from a declaration the server itself pins on a request it builds. Never from
 * the body or the text: a session that could name its own sender could sign as
 * any other one. What cannot be proven is written as `unknown`.
 */

import type { Database } from "bun:sqlite";
import { decodeCol } from "../../shared/message-blob";
import type { ContentBlock, MessageParty, MessageRoute } from "../../shared/types";
import type { TaskComment } from "../../shared/board";
import { AGENT_AUTHOR_PREFIX } from "../../shared/comment-author";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { normalizeExternalId, type Sender } from "../../scripts/lib/person-identities";
import { claimedSessionKey, sessionProof } from "../../scripts/lib/bridge/session-token";

const NAME_CAP = 200;

/** What the server knows of a sender when it builds or forwards a request. */
export interface DeclaredSender {
  /** The sending chat, already proven by whoever declares it; null = unproven. */
  sessionKey?: string | null;
  /** A sender with no chat of its own (a scheduled job). */
  party?: MessageParty;
  /** The sender's row in flight, read while its turn was still running. */
  sourceMessageId?: string;
  /** A route already worked out on the first request (a replayed message). */
  route?: MessageRoute;
  /** A trusted channel says a person typed the message it dispatches. */
  byPerson?: boolean;
  /** The cards whose outcome this wake reports. */
  cards?: MessageParty[];
}

type LiveTurns = ReadonlyMap<string, { messageId: string }>;

// Keyed by the request object: only server code holds it, no header or body can fill this.
const declared = new WeakMap<Request, DeclaredSender>();

export function declareSender(req: Request, sender: DeclaredSender): void {
  declared.set(req, sender);
}

/** The session whose token the request carries, or null. */
export function provenSessionKey(req: Request, home: string = topicsHome()): string | null {
  const sessionKey = claimedSessionKey(req);
  return sessionKey && sessionProof(req, home, sessionKey) === "valid" ? sessionKey : null;
}

/** The sending end of a request a route received, when `claimed` is the session its URL names. */
export function senderOfSession(req: Request, claimed: string, turns: LiveTurns): DeclaredSender {
  const sessionKey = provenSessionKey(req) === claimed ? claimed : null;
  return { sessionKey, sourceMessageId: sessionKey ? turns.get(sessionKey)?.messageId : undefined };
}

const unknownParty = (): MessageParty => ({ kind: "unknown", id: null, name: null });

interface TopicRow { id: string; name: string; session_key: string; project_path: string | null; machine_id: string | null }

const TOPIC_COLUMNS = "SELECT id, name, session_key, project_path, machine_id FROM topics";

function partyOfSession(db: Database, sessionKey: string): MessageParty {
  const topic = db.query(`${TOPIC_COLUMNS} WHERE session_key = ?`).get(sessionKey) as TopicRow | null;
  return topic ? partyOfRow(db, topic) : unknownParty();
}

/** A chat by its id, with the name it has today; null when no chat has that id. */
export function partyOfTopic(db: Database, topicId: string): MessageParty | null {
  const topic = db.query(`${TOPIC_COLUMNS} WHERE id = ?`).get(topicId) as TopicRow | null;
  return topic ? partyOfRow(db, topic) : null;
}

/**
 * The card's comments with the session that signed each one, as it is called
 * today. The signature (`agent:<topicId>`) comes from the credential the
 * comment was posted with; one that names no chat stays without a sender.
 */
export function withCommentSenders(db: Database, comments: TaskComment[]): TaskComment[] {
  const seen = new Map<string, MessageParty | null>();
  return comments.map((c) => {
    if (!c.author?.startsWith(AGENT_AUTHOR_PREFIX)) return c;
    const topicId = c.author.slice(AGENT_AUTHOR_PREFIX.length);
    if (!seen.has(topicId)) {
      let party: MessageParty | null = null;
      // A bench that mounts the task tables alone has no chats to name.
      try { party = partyOfTopic(db, topicId); } catch { /* no topics table */ }
      seen.set(topicId, party);
    }
    const sender = seen.get(topicId);
    return sender ? { ...c, sender } : c;
  });
}

/** Is this card or chat shared with the guest who reads? */
export type SharedWith = (type: "task" | "topic", id: string) => boolean;

/** One end of a message as a guest gets it: its name only when that chat or card is shared with them, its folder and machine never. */
export function partyForGuest(party: MessageParty, shared: SharedWith): MessageParty {
  const chat = !!party.topicId && shared("topic", party.topicId);
  if (!chat && !(party.kind === "card" && party.id && shared("task", party.id))) return { kind: party.kind, id: null, name: null };
  return { kind: party.kind, id: party.id, name: party.name, ...(chat ? { topicId: party.topicId } : {}) };
}

/** The marks of a row as a guest gets them. */
export function blocksForGuest(blocks: readonly ContentBlock[], shared: SharedWith): ContentBlock[] {
  return blocks.map((b) => {
    if ("cards" in b && b.cards) b = { ...b, cards: b.cards.map((c) => partyForGuest(c, shared)) };
    if (!("route" in b) || !b.route) return b;
    const from = partyForGuest(b.route.from, shared);
    // The ids of the rows at the other end go with its chat.
    return { ...b, route: { ...(from.topicId ? b.route : {}), from, to: partyForGuest(b.route.to, shared) } };
  });
}

/** Somebody writing from a channel, as its adapter declared them. The server alone calls this, once it trusts the request. */
export function channelParty(sender: Sender): MessageParty {
  return { kind: "channel", id: `${sender.channel}:${normalizeExternalId(sender.channel, sender.id)}`, name: sender.name.slice(0, NAME_CAP) };
}

/** A chat as one end of a message: the sub-agent it is, the card it works on, or itself. */
function partyOfRow(db: Database, topic: TopicRow): MessageParty {
  const where = {
    topicId: topic.id,
    ...(topic.project_path ? { projectPath: topic.project_path } : {}),
    ...(topic.machine_id ? { machineId: topic.machine_id } : {}),
  };
  const named = (kind: MessageParty["kind"], id: string, name: string): MessageParty =>
    ({ kind, id, name: name.slice(0, NAME_CAP), ...where });
  // An adopted chat is still the chat the person knows, not a child of another.
  const child = db.query("SELECT id, name FROM subagents WHERE session_key = ? AND adopted_at IS NULL")
    .get(topic.session_key) as { id: string; name: string } | null;
  if (child) return named("subagent", child.id, child.name);
  const card = db.query("SELECT id, text FROM tasks WHERE assigned_topic_id = ? ORDER BY updated_at DESC LIMIT 1")
    .get(topic.id) as { id: string; text: string } | null;
  if (card) return named("card", card.id, card.text);
  return named("chat", topic.id, topic.name);
}

/**
 * The row in the sender's chat that this message answers: one the running turn
 * was opened with, or had steered in, that came from the chat now written to.
 * Only the first message back answers it: the next ones are requests of their own.
 */
function replyTarget(db: Database, fromSessionKey: string, turnRowId: string, toTopicId: string, toSessionKey: string): string | undefined {
  const rows = db.query(
    `SELECT id, blocks FROM messages WHERE session_key = ?1 AND role = 'user' AND sort_order >= (
       SELECT p.sort_order FROM messages t JOIN messages p ON p.id = t.parent_id WHERE t.id = ?2
     ) ORDER BY sort_order DESC`,
  ).all(fromSessionKey, turnRowId) as Array<{ id: string; blocks: unknown }>;
  const target = rows.find((r) => {
    const blocks = JSON.parse(decodeCol(r.blocks) ?? "[]") as ContentBlock[];
    return blocks.some((b) => (b.kind === "agent-message" || b.kind === "steered") && b.route?.from.topicId === toTopicId);
  })?.id;
  if (!target) return undefined;
  // A row with a route is never compressed (`encodeCol`), so its text can be searched.
  const answered = db.query(
    `SELECT 1 FROM messages WHERE session_key = ?1 AND role = 'user' AND typeof(blocks) = 'text'
       AND instr(blocks, ?2) > 0 LIMIT 1`,
  ).get(toSessionKey, `"replyTo":${JSON.stringify(target)}`);
  return answered ? undefined : target;
}

function messageRoute(db: Database, turns: LiveTurns, sender: DeclaredSender, toSessionKey: string): MessageRoute {
  if (sender.route) return sender.route;
  const to = partyOfSession(db, toSessionKey);
  const fromKey = sender.sessionKey ?? null;
  const from = sender.party ?? (fromKey ? partyOfSession(db, fromKey) : unknownParty());
  const sourceMessageId = sender.sourceMessageId ?? (fromKey ? turns.get(fromKey)?.messageId : undefined);
  const replyTo = fromKey && sourceMessageId && to.topicId
    ? replyTarget(db, fromKey, sourceMessageId, to.topicId, toSessionKey) : undefined;
  return { from, to, ...(sourceMessageId ? { sourceMessageId } : {}), ...(replyTo ? { replyTo } : {}) };
}

/**
 * What the chat route knows about who sent the message of this request, with
 * the route worked out now, while the sender's turn is still running. No route
 * = a person wrote it (or a wake with nothing to add).
 *
 * `channel` is the trusted `sender` of a channel turn. The owner's own message
 * is the person's; a request that also carries a session's credential is that
 * session's, whatever channel it declares.
 */
export function senderOfRequest(
  db: Database, turns: LiveTurns, req: Request, toSessionKey: string, sentByAgent: boolean, channel: Sender | null = null,
): DeclaredSender {
  const said = declared.get(req) ?? (!sentByAgent && channel && !channel.owner ? { party: channelParty(channel) } : undefined);
  const routed = sentByAgent || said?.sessionKey !== undefined || !!said?.party || !!said?.route;
  if (!routed) return { ...said };
  return { ...said, route: messageRoute(db, turns, said ?? { sessionKey: provenSessionKey(req) }, toSessionKey) };
}
