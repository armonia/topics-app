/**
 * What the attention store (`store.ts`) is given from outside, and the values
 * it starts from until `configureAttentionStore` replaces them.
 */
import type { Database } from "bun:sqlite";
import { getDatabase } from "../../scripts/lib/db/db";
import { recordNotificationRow } from "../notification-registry";
import { markGroupNotificationsSeen } from "../db/notification-log";
import { sendNotice, type OutgoingPushPayload } from "../push-service";
import type { NoticeType } from "../../shared/notice-routing";
import type { NotificationRecordInput, NotificationRow } from "../../shared/notification-log";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { SEEN_DWELL_MS } from "../../shared/attention";

// ─────────────────────────────────────────────────────────────────────────────
// Dependencies, injected at bootstrap (`createAppContext`) like the push
// triggers and the notification registry: the module stays testable with two
// fake functions.
// ─────────────────────────────────────────────────────────────────────────────

/** What the store needs to word an announce, read where it lives. */
export interface SubjectDescription {
  /** The chat's or the card's name. */
  name?: string | null;
  /** Muted topic or project (MUTE-01, MUTE-03): the row is written, the announce is not. */
  silenced?: boolean;
  projectId?: string | null;
  /** A card in review: its pending question, and whether the agent's last word asks something. */
  question?: unknown;
  isAsk?: boolean | null;
  /** A parked card: `failed`, `blocked` or `waited_out`. */
  parkState?: string | null;
}

export interface AttentionStoreDeps {
  /** The database, or null for a store held in memory only (unit tests). */
  db: () => Database | null;
  /** To every socket of the person: `broadcastToAll` already keeps `attention:*` off guests. */
  broadcast: (frame: OutboundMessage) => void;
  now: () => number;
  /** The chat's unread counter. */
  unreadOf: (topicId: string) => number;
  /** The chats with unread messages, in one read; null = ask `unreadOf` chat by chat. */
  unreadTopics: () => ReadonlySet<string> | null;
  /** The chat seen: its unread goes to zero (same write as `markTopicSeen`). */
  resetUnread: (topicId: string) => void;
  /** Writes one history row; `null` when it was not written (dedup, archived topic). */
  recordRow: (input: NotificationRecordInput) => NotificationRow | null;
  /** The subject's rows seen, those written before `before` when given. */
  markRowsSeen: (subject: string, before?: string | null) => number;
  sendPush: (payload: OutgoingPushPayload, type: NoticeType) => void;
  describe: (subject: string) => SubjectDescription | null;
  /** How long a background that just emptied waits for the wake's turn (T7). */
  graceMs: number;
  /** A chat's server right now (BGVIS-09, `isChatServerTask`): never in its map, whoever writes it. */
  isServerTask: (subject: string, taskId: string) => boolean;
  /** Is this subject a sub-agent (a row in `subagents`)? Its attention stays quiet until the person opens it. */
  isSubagent: (subject: string) => boolean;
  /** Write down that a person engaged with this sub-agent: it survives a restart. */
  engageSubagent: (subject: string) => void;
  /** A person engaged with this sub-agent before (on record, any process). */
  subagentEngaged: (subject: string) => boolean;
  /** How long a sub-agent stays in front before the focus counts as engaged: the seen's dwell. */
  engageDwellMs: number;
}

function defaultDb(): Database | null {
  try {
    return getDatabase();
  } catch {
    return null;
  }
}

export const DEFAULT_DEPS: AttentionStoreDeps = {
  db: defaultDb,
  broadcast: () => {},
  now: () => Date.now(),
  unreadOf: () => 0,
  unreadTopics: () => null,
  resetUnread: () => {},
  recordRow: (input) => recordNotificationRow(input),
  markRowsSeen: (subject, before) => markGroupNotificationsSeen(subject, before),
  sendPush: (payload, type) => { sendNotice(type, payload).catch((err) => console.warn("[attention] push failed:", err?.message || err)); },
  describe: () => null,
  graceMs: 5_000,
  isServerTask: () => false,
  isSubagent: () => false,
  engageSubagent: () => {},
  subagentEngaged: () => false,
  engageDwellMs: SEEN_DWELL_MS,
};
