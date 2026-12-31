/** The row of a message that waited for its chat (`lib/waiting-messages.ts`). */
import { userRowMarks } from "../lib/user-row-marks";
import { waitingCarried, waitingInLine } from "../lib/turn-steer";
import { onTurnEnded } from "../lib/turn-ended";
import { adoptLine, bindWaiting, holdBatch, joinLine, takeLine, type Batch, type WaitingMessage } from "../lib/waiting-messages";
import { existsSync } from "node:fs";
import type { IdempotencyCache } from "../lib/idempotency-cache";
import type { AppContext, Topic } from "../types";

export function storeWaiting(
  ctx: AppContext,
  takenKeys: IdempotencyCache,
  bumpTopicActivity: (topic: Topic) => void,
  sessionKey: string,
  topic: Topic | null | undefined,
  waiting: WaitingMessage,
): { rowId: string; content: string } | null {
  // Written by a turn that never reached the model: the row is there.
  if (waiting.row) return { rowId: waiting.row, content: waiting.text };
  const b = waiting.body;
  const marks = userRowMarks({
    goalNudge: b.goalNudge, hookNudge: b.hookNudge, hookAsker: b.hookAsker, toolBudgetResume: b.toolBudgetResume,
    dispatched: b.dispatched === true, commentIds: b.dispatchedFor, processExit: b.processExit,
    subagentResults: b.subagentResults, subagentResultsShown: b.subagentResultsShown, cardOutcome: b.cardOutcome,
    route: waiting.sender.route, cards: waiting.sender.cards, byPerson: waiting.sender.byPerson,
  } as never);
  let stored: ReturnType<AppContext["appendLocalMessage"]>;
  try {
    // Listed on disk before its row: the insert links the two in one write.
    if (waiting.volatile) joinLine(sessionKey, { ...waiting, volatile: false });
    stored = ctx.appendLocalMessage(sessionKey, "user", waiting.text, (waiting.author ?? undefined) as never, marks, waiting.key);
  } catch (err) {
    console.warn(`[chat] ${sessionKey}: a waiting message was not stored: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  bindWaiting(sessionKey, { ...waiting, row: stored.id });
  takenKeys.remember(`${sessionKey} ${waiting.key}`, stored.id);
  waitingCarried(sessionKey, waiting.id, stored.id);
  if (topic) {
    ctx.broadcastToAll({
      type: "message:new", topicId: topic.id, sessionKey, role: "user",
      messageId: stored.id, content: waiting.text, preview: waiting.text.slice(0, 100),
      ...(stored.blocks?.length ? { blocks: stored.blocks } : {}),
      clientMessageId: waiting.key,
    });
    bumpTopicActivity(topic);
  }
  return { rowId: stored.id, content: waiting.text };
}

/**
 * What the model reads of a waiting message: with the note worked out for its
 * own writer when it arrived, or the bare words when there is none.
 */
export function readOf(waiting: WaitingMessage): string {
  return typeof waiting.body.modelText === "string" ? waiting.body.modelText : waiting.text;
}

/** The fields of a request that wait with its message. */
export function keptBody(body: Record<string, unknown>, sentByAgent: boolean): Record<string, unknown> {
  const { messages: _, steer: _s, deliverWhenIdle: _d, savingStoredRow: _r, resumeRow: _u, ...kept } = body;
  // Told from the credential too, which a later send does not carry.
  return sentByAgent ? { ...kept, fromAgent: true } : kept;
}

/**
 * How a request joins the chat's line: the copy it keeps of its words, and the
 * write itself. What the model reads of a message is worked out with its own
 * writer, when it arrives: a turn that carries several never reads one with
 * another's rights.
 */
export function lineOf(from: {
  ctx: AppContext; sessionKey: string; body: Record<string, unknown>; sentByAgent: boolean;
  told: (text: string) => string; author: WaitingMessage["author"] | undefined; sender: WaitingMessage["sender"];
}) {
  const { ctx, sessionKey, body, sender } = from;
  const kept = (text: string) => ({ ...keptBody(body, from.sentByAgent), modelText: from.told(text) });
  /** An answer when the disk did not take it: 202 says the message is written. */
  const inLine = (id: string, key: string, text: string, volatile = false, taken = false): Response | null => {
    // A row written before the turn (the saving phase) is not written again.
    const row = typeof body.savingStoredRow === "string" ? { row: body.savingStoredRow } : {};
    try {
      joinLine(sessionKey, { id, key, text, author: from.author as WaitingMessage["author"], sender, body: kept(text), volatile, taken, ...row });
    } catch (err) {
      return ctx.json({ error: `the message was not saved, send it again: ${err instanceof Error ? err.message : String(err)}`, code: "waiting_not_saved" }, 503);
    }
    waitingInLine(sessionKey, id);
    return null;
  };
  return { kept, inLine };
}

/**
 * What the turn of a request takes from the line. Those that arrived before its
 * own message are written at once, into `carried`; `hold` writes the others,
 * after its row, and lists them all until the model speaks.
 */
export function takeForTurn(
  store: (waiting: WaitingMessage) => { rowId: string; content: string } | null,
  turn: {
    sessionKey: string; body: Record<string, unknown>; words: string | null;
    ownKey: string | null; adopted: boolean; carried: Array<{ rowId: string; content: string; read: string }>;
  },
): {
  after: WaitingMessage[];
  /** What the model reads of the turn's own message, when it waited in line. */
  ownRead: string | undefined;
  /** Nothing starts: what was taken waits again. */
  abandon(): void;
  hold(lead: { rowId: string; key: string | null; text: string; author: unknown; sender: WaitingMessage["sender"]; body: Record<string, unknown> } | null): Batch | undefined;
} {
  const { sessionKey, body, carried } = turn;
  const resumedRow = typeof body.resumeRow === "string" ? body.resumeRow : null;
  const line: ReturnType<typeof takeLine> = turn.words !== null ? takeLine(sessionKey, turn.ownKey, resumedRow, body) : { before: [], after: [] };
  const held: string[] = turn.adopted ? adoptLine(sessionKey) : [];
  const write = (waiting: WaitingMessage) => {
    const row = store(waiting);
    if (row) {
      carried.push({ ...row, read: readOf(waiting) });
      held.push(waiting.key);
    } else holdBatch(sessionKey, [waiting.key])?.release();
  };
  line.before.forEach(write);
  return {
    after: line.after,
    ownRead: typeof line.own?.body.modelText === "string" ? line.own.body.modelText : undefined,
    abandon() {
      holdBatch(sessionKey, [...held, ...line.after.map((w) => w.key), ...(line.own ? [line.own.key] : [])])?.release();
    },
    hold(lead) {
      // A message that travels with others, or was in line itself, stays listed with them.
      if (lead && (line.own || line.before.length > 0 || line.after.length > 0)) {
        const key = lead.key ?? `row-${lead.rowId}`;
        const own: WaitingMessage = line.own ?? { id: key, key, text: lead.text, author: lead.author, sender: lead.sender, body: lead.body };
        bindWaiting(sessionKey, { ...own, row: lead.rowId }, line.after[0]?.key);
        held.push(own.key);
        // Sent again by the machine ceiling, nobody else says its row to whoever asks about its 202.
        if (line.own) waitingCarried(sessionKey, own.id, lead.rowId);
      }
      // Those that arrived after this message are written after its row.
      line.after.forEach(write);
      return holdBatch(sessionKey, held);
    },
  };
}

/**
 * Test seam (`TOPICS_E2E`): while the named file exists, a turn that carries
 * waiting messages stops between their rows and the send, so a test can kill
 * the server there.
 */
export async function holdSend(batch: Batch | undefined): Promise<void> {
  const file = process.env.TOPICS_E2E ? process.env.TOPICS_E2E_HOLD_SEND : undefined;
  while (batch && file && existsSync(file)) await Bun.sleep(50);
}

/** From the start of the turn its end decides for what it holds, not the route's exit. */
export function releaseAtTurnEnd(sessionKey: string, batch: Batch | undefined): void {
  if (!batch) return;
  const off = onTurnEnded((sk) => { if (sk === sessionKey) { off(); batch.release(); } });
}

/** A message the ceiling held, listed again after a restart. The ceiling keeps it on disk. */
export function listHeld(held: { sessionKey: string; payload: string; sender?: WaitingMessage["sender"] | null }): void {
  const body = JSON.parse(held.payload) as Record<string, unknown>;
  const last = (body.messages as Array<{ role?: unknown; content?: unknown }> | undefined)?.at(-1);
  const key = body.clientMessageId;
  const text = last?.role === "user" && typeof last.content === "string" ? last.content : "";
  if (typeof key !== "string" || !text.trim() || text.trim().startsWith("/") || body.questionAnswer || body.scheduledJob || body.hookNudge) return;
  // The note for the model is the server's to write, never the request's.
  const { messages: _, modelText: _m, ...kept } = body;
  joinLine(held.sessionKey, { id: key, key, text, author: null, sender: held.sender ?? {}, body: kept, volatile: true });
  waitingInLine(held.sessionKey, key);
}
