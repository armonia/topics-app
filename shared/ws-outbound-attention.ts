/**
 * Outbound frames of the notification log, attention state and notices.
 * Registered in `OUTBOUND_SCHEMAS` by `./ws-outbound`.
 */
import { z } from 'zod/mini';

// ---- Notification history ---------------------------------------------------

/**
 * One row of the notification log (`shared/notification-log.ts`,
 * `NotificationRow`), as it travels in `attention:updated.history`.
 */
const notificationRowSchema = z.looseObject({
  id: z.string(),
  createdAt: z.string(),
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  targetKind: z.nullable(z.string()),
  targetId: z.nullable(z.string()),
  targetUrl: z.nullable(z.string()),
  source: z.string(),
  groupKey: z.nullable(z.string()),
  seenAt: z.nullable(z.string()),
});

// ---- Attention (notifications-redesign) -------------------------------------

const attentionTaskSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  label: z.string(),
  startedAt: z.string(),
  recurring: z.optional(z.boolean()),
});

/** One subject's attention state (`shared/attention.ts`, `AttentionSnapshot`). */
const attentionSnapshotSchema = z.looseObject({
  subject: z.string(),
  state: z.enum(['idle', 'working', 'needs-you', 'finished']),
  reason: z.nullable(z.string()),
  outcome: z.nullable(z.string()),
  detail: z.nullable(z.string()),
  since: z.string(),
  epoch: z.number(),
  seenEpoch: z.number(),
  lit: z.boolean(),
  unread: z.number(),
  turnUnseen: z.boolean(),
  lastTurnAt: z.nullable(z.string()),
  background: z.array(attentionTaskSchema),
  permissionCall: z.optional(z.nullable(z.string())),
});

/**
 * Every subject that is not idle, and the idle ones that still say something
 * (unread messages), at every open of a socket of the person and once after a
 * start with much to say: the client REPLACES its attention store with it
 * (ATTN-07). Owner-only.
 * Sender `server/attention/store.ts` (`attentionInitFrame`), through the WS
 * open burst in `server.ts`.
 */
export const attentionInitSchema = z.looseObject({
  type: z.literal('attention:init'),
  rows: z.array(attentionSnapshotSchema),
});

const noticeSoundSchema = z.looseObject({ id: z.string(), volume: z.number(), repeat: z.number() });

/** `NoticeRoute` (`shared/notice-routing.ts`): what the receiving person's preferences say of an announce. */
const noticeRouteSchema = z.looseObject({ mac: z.boolean(), phone: z.boolean(), sound: z.nullable(noticeSoundSchema) });

/**
 * «Send a test», to the windows of the person who asked. The one that draws it
 * answers on `POST /api/notifications/test/:id/answer`. Sender
 * `server/notices/test-notice.ts`.
 */
export const noticeTestSchema = z.looseObject({
  type: z.literal('notice:test'),
  id: z.string(),
  title: z.string(),
  body: z.string(),
  sound: z.nullable(noticeSoundSchema),
});

/**
 * An unanswered «decide» rings again, to the windows of one person: a sound, no
 * banner. `id` is one per round, what the windows claim so that one plays it.
 * Sender `server/notices/decide-reminder.ts`.
 */
export const noticeRingSchema = z.looseObject({
  type: z.literal('notice:ring'),
  id: z.string(),
  sound: noticeSoundSchema,
});

/**
 * One subject's state changed: state, epoch, seen, unread, tasks. `live` is
 * false for a recomposition at boot, which never announces. `announce` comes
 * with a new epoch: the banner's words, and `bornSeen` when the subject was in
 * front of the person. `history` is the log row that epoch wrote, when it
 * wrote one: the inbox's «History» tab grows from it without a read (it
 * replaced `notification:new`, tasks.md 6.2). Owner-only. Sender
 * `server/attention/store.ts`.
 */
export const attentionUpdatedSchema = z.looseObject({
  type: z.literal('attention:updated'),
  row: attentionSnapshotSchema,
  live: z.boolean(),
  announce: z.optional(z.looseObject({
    title: z.string(),
    body: z.string(),
    tag: z.string(),
    url: z.string(),
    noticeType: z.optional(z.string()),
    route: z.optional(noticeRouteSchema),
  })),
  bornSeen: z.optional(z.boolean()),
  history: z.optional(notificationRowSchema),
});

/**
 * A history row that no transition of a subject wrote (a system notice, the
 * log's public `POST /api/notifications`): no `attention:updated` carries it,
 * so it travels alone and the inbox's «History» tab grows live. The row of a
 * transition travels in that transition's `attention:updated.history`.
 * Owner-only. Sender `server/attention/store.ts` (`recordHistoryRow`).
 */
export const attentionHistorySchema = z.looseObject({
  type: z.literal('attention:history'),
  row: notificationRowSchema,
});
