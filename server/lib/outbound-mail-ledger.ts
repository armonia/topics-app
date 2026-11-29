/**
 * A MAIL LEAVES ONCE, EVEN ACROSS A RESTART (agent mail change, rule P8).
 *
 * The send gate (`outbound-gate.ts`) keeps its holds in process memory: that is
 * right for "one question per card at a time" and wrong for "one send per
 * message", because a restart or a lost HTTP answer made the bridge ask again
 * for the same message, and a second yes sent it twice. What makes it once is
 * the delivery register of the schedule engine (`deliveries`, rule R23), used
 * here with its own states and its own boot rule, never a second register:
 *
 *   pending -> delivering -> delivered | delivery_failed | unknown
 *   pending -> not_delivered (the person said no)
 *
 * - The KEY is born in the bridge at every `send_mail` call and rides every leg
 *   and every retry of that call. It is not a digest of the content: the same
 *   message wanted twice is two calls, two questions, two mails.
 * - The question is a `pending` row holding the message. After a restart a
 *   press of the confirm label on that question reaches `answerPendingMailFromThread`,
 *   and the server sends from the row.
 * - `delivering` is written before the CLI starts. A row found `delivering`
 *   when the server starts again becomes `unknown`, and so does a send whose
 *   CLI hit its deadline. An `unknown` mail is then RECONCILED, not left to a
 *   person (decided 28/11): the server looks in the sender's sent folder
 *   (`outbound-mail-reconcile.ts`) and records it `delivered` when it is there,
 *   sends it again when Gmail proves it absent, and otherwise leaves it
 *   `unknown`, marked `settled` with the reason, and tells the card once.
 */
import type { Database } from "bun:sqlite";
import { createDeliveryRegistry, type DeliveryRegistry } from "../schedule/deliver/registry";
import type { OtherSentMail } from "./outbound-mail-reconcile";
import type { FrozenAttachments } from "./outbound-staging";

export const MAIL_DELIVERY_KIND = "mail";

/** Letters, digits and dashes, bounded: the key is an identity, not a place to carry text. */
const CALL_KEY = /^[A-Za-z0-9-]{8,80}$/;

/** The register key of one `send_mail` call, or null when the caller sent none (an older bridge). */
export function mailDeliveryKey(value: unknown): string | null {
  return typeof value === "string" && CALL_KEY.test(value) ? `mail:${value}` : null;
}

/** What a `pending` row holds until its outcome: everything the server needs to send it alone. */
export interface MailPayload {
  sessionKey: string;
  account: string;
  to: string;
  subject: string;
  body: string;
  cc?: string;
  frozen: FrozenAttachments;
  /** The thread row of the question, once the card road drew it. */
  askId?: string;
  /**
   * Set when the sent-folder check reached a verdict that is not a send or a
   * delivery (Exchange copy missing, same subject with another text): the row
   * stays `unknown` and nothing checks it again by itself.
   */
  settled?: string;
  /** The card lines already written for this row, so each is written once. */
  told?: string[];
}

/** What `delivered` keeps in `detail`, so a retry of the same key gets the same answer. */
export interface MailSentRecord {
  account: string;
  to: string;
  subject: string;
  traced: boolean;
  messageId?: string;
}

/**
 * The message id the adapter printed, when it printed one. `gws +send` answers
 * the Gmail resource (`{"id": ...}`); other adapters may say `messageId`.
 */
export function messageIdOf(stdout: string): string | undefined {
  const text = stdout.trim();
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  try {
    const parsed = JSON.parse(text.slice(start)) as Record<string, unknown>;
    const found = parsed.messageId ?? parsed.message_id ?? parsed.id;
    return typeof found === "string" && found.trim() ? found.trim().slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

/** How the detail of a row cut by the CLI deadline starts (written by `routes/outbound-mail-send.ts`). */
export const DEADLINE_DETAIL = "the CLI did not answer within";

export interface MailLedger {
  registry: DeliveryRegistry;
  /** The `pending` row whose question is the thread row `askId`, if any. */
  pendingByAsk(askId: string): string | null;
  /**
   * Boot, for the mail rows: what was mid-send becomes `unknown` (the same rule
   * the register applies), and every `unknown` mail with a payload that is not
   * `settled` is returned, told about or not: a second restart before the
   * check must still check.
   */
  recoverAtBoot(): Array<{ key: string; payload: MailPayload }>;
  /**
   * An `unknown`, not settled mail row, with the time its question was written
   * and what cut it (`deadline`: the CLI did not answer in time; `stop`: the
   * server stopped mid-send); null otherwise.
   */
  reconcilable(key: string): { payload: MailPayload; createdAtMs: number; attempts: number; cutBy: "stop" | "deadline" } | null;
  /** The OTHER mail rows recorded `delivered` at or after `sinceMs`: what their sends left in a sent folder is theirs. */
  otherSentMail(exceptKey: string, sinceMs: number): OtherSentMail[];
  /** Marks the row settled with a reason; true for the one caller that set it. */
  settle(key: string, reason: string): boolean;
  /** True the first time `what` is told for this row, false after: a card line is written once. */
  markTold(key: string, what: string): boolean;
}

export function createMailLedger(db: Database, now: () => Date = () => new Date()): MailLedger {
  const registry = createDeliveryRegistry(db, now);
  return {
    registry,
    pendingByAsk(askId) {
      const row = db.query("SELECT key FROM deliveries WHERE kind = ? AND state = 'pending' AND json_extract(payload_json, '$.askId') = ? LIMIT 1")
        .get(MAIL_DELIVERY_KIND, askId) as { key: string } | null;
      return row?.key ?? null;
    },
    recoverAtBoot() {
      // Order free with the engine's own boot step: whichever runs first turns
      // `delivering` into `unknown`; the verdict marks live in the row.
      registry.recoverAtBoot();
      const rows = db.query("SELECT key, payload_json FROM deliveries WHERE kind = ? AND state = 'unknown' AND payload_json IS NOT NULL AND json_extract(payload_json, '$.settled') IS NULL")
        .all(MAIL_DELIVERY_KIND) as Array<{ key: string; payload_json: string }>;
      return rows.map((row) => ({ key: row.key, payload: JSON.parse(row.payload_json) as MailPayload }));
    },
    reconcilable(key) {
      const row = db.query("SELECT payload_json, created_at, attempts, detail FROM deliveries WHERE key = ? AND kind = ? AND state = 'unknown' AND payload_json IS NOT NULL AND json_extract(payload_json, '$.settled') IS NULL")
        .get(key, MAIL_DELIVERY_KIND) as { payload_json: string; created_at: string; attempts: number; detail: string | null } | null;
      const createdAtMs = row ? Date.parse(row.created_at) : NaN;
      if (!row || !Number.isFinite(createdAtMs)) return null;
      // The boot rewrites the detail of every row it judges, so the detail says the last cut.
      const cutBy = row.detail?.startsWith(DEADLINE_DETAIL) ? "deadline" : "stop";
      return { payload: JSON.parse(row.payload_json) as MailPayload, createdAtMs, attempts: row.attempts, cutBy };
    },
    otherSentMail(exceptKey, sinceMs) {
      const rows = db.query(`SELECT CASE WHEN json_valid(detail) THEN json_extract(detail, '$.messageId') END AS id,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.account') END AS account,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.to') END AS to_field,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.subject') END AS subject,
          created_at, updated_at
        FROM deliveries WHERE kind = ? AND state = 'delivered' AND key != ? AND updated_at >= ?`)
        .all(MAIL_DELIVERY_KIND, exceptKey, new Date(sinceMs).toISOString()) as Array<{ id: unknown; account: unknown; to_field: unknown; subject: unknown; created_at: string; updated_at: string }>;
      const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
      return rows.flatMap((r) => {
        const createdAtMs = Date.parse(r.created_at);
        const deliveredAtMs = Date.parse(r.updated_at);
        if (!Number.isFinite(createdAtMs) || !Number.isFinite(deliveredAtMs)) return [];
        return [{ messageId: r.id === null || r.id === undefined ? undefined : String(r.id), account: text(r.account), to: text(r.to_field), subject: text(r.subject), createdAtMs, deliveredAtMs }];
      });
    },
    settle(key, reason) {
      return db.prepare("UPDATE deliveries SET payload_json = json_set(payload_json, '$.settled', ?), updated_at = ? WHERE key = ? AND state = 'unknown' AND payload_json IS NOT NULL AND json_extract(payload_json, '$.settled') IS NULL")
        .run(reason, now().toISOString(), key).changes === 1;
    },
    markTold(key, what) {
      // `told` is a JSON array; the EXISTS guard makes the append happen once per `what`.
      return db.prepare(`UPDATE deliveries SET payload_json = json_set(payload_json, '$.told', json(json_insert(COALESCE(json_extract(payload_json, '$.told'), '[]'), '$[#]', ?))), updated_at = ?
        WHERE key = ? AND payload_json IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(payload_json, '$.told'), '[]')) WHERE value = ?)`)
        .run(what, now().toISOString(), key, what).changes === 1;
    },
  };
}

/**
 * THE ANSWER THAT ARRIVES WITH NOBODY WAITING. The board thread calls this when
 * a quick reply names a question that has no live rendez-vous: after a restart,
 * or once the agent stopped polling. The outbound router registers the handler,
 * because it owns the CLI, the roster and the trace on the card.
 */
type PendingMailAnswer = (askId: string, text: string) => boolean;
let pendingMailAnswer: PendingMailAnswer | null = null;

export function registerPendingMailAnswer(handler: PendingMailAnswer | null): void {
  pendingMailAnswer = handler;
}

/** True when the answer was about a mail still waiting: the caller must not treat it as an ordinary comment. */
export function answerPendingMailFromThread(askId: string | undefined, text: string): boolean {
  if (!askId || !pendingMailAnswer) return false;
  try {
    return pendingMailAnswer(askId, text);
  } catch (error) {
    console.warn("[outbound] answer to a pending mail failed:", error);
    return false;
  }
}
