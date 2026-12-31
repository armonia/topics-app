/**
 * THE RULES ENGINE (rule P9): looks at what the receiving round stored and does the actions of the rules, once.
 *
 * A message that answers a mail an agent sent (its `In-Reply-To` is in the register of sent mail) is also routed
 * into the chat that sent it, before and whatever the rules say: that is a `chat` action recorded under the fixed
 * rule id `REPLY_RULE_ID`, so it goes through the same two steps and happens once.
 *
 * Three steps, each safe to repeat after a stop at any point:
 *  1. the receiving round writes `mail_rule_owed` in its own transaction (`onStored`): a message is owed a look;
 *  2. `sweep` looks at an owed message, writes one `mail_rule_actions` row per action of each rule that fits (the unique
 *     key adds nothing on a second look) and only then drops the message from the owed list;
 *  3. `sweep` does the `pending` actions and closes each one conditionally. The card carries an idempotency key, the
 *     alert a scope key and the draft op the action id, so a stop between the effect and the close repeats a call the
 *     key makes harmless. Nothing here sends a mail.
 */
import type { Database } from "bun:sqlite";
import { createBeat } from "../../lib/beat";
import { createMailLedger } from "../../lib/outbound-mail-ledger";
import type { TaskService } from "../../services/tasks";
import type { InboxAlert } from "../inbox/inbox";
import type { Mailbox } from "../../../scripts/mail-adapters/lib/mailboxes";
import type { StoredMessage } from "../inbox/store";
import type { ChatWakeTarget } from "../waits/chat-wake";
import { senderFits, senderVerified } from "../waits/store";
import { chatMailText } from "./chat-text";
import { skipsModel } from "./prefilter";
import type { Classify } from "./classify";
import { answersOwnMail, clearOwed, closeAction, listRules, messageFacts, oweMessages, owedMessages, pendingActions, planAction, planRow, sentIdsFor, type OwedMessage } from "./store";
import { REPLY_RULE_ID, type MailRule, type RuleActionRow } from "./types";

const BEAT_MS = 5_000;

/** The fixed text of a card born from a mail: mailbox, sender and message id. Never the subject, never the body. */
export function cardText(row: Pick<RuleActionRow, "mailbox" | "sender" | "providerId">): { title: string; description: string } {
  const sender = row.sender.replace(/\s+/g, " ").slice(0, 120);
  return {
    title: `Mail on ${row.mailbox} from ${sender} (${row.providerId.slice(0, 80)})`,
    description: [
      `A mail arrived on mailbox "${row.mailbox}" from ${sender}.`,
      `Message id: ${row.providerId.slice(0, 200)}.`,
      "The card carries no subject and no body. Read the message with read_mail; this card does not start by itself.",
    ].join("\n"),
  };
}

export interface RulesOptions {
  db: Database;
  mailboxes: () => Mailbox[];
  svc: Pick<TaskService, "create">;
  classify: Classify;
  /** The owner's alert; `quiet` keeps the action pending for the next round. */
  alert: (alert: InboxAlert) => "sent" | "already_today" | "quiet";
  /** The `draft` op of the mailbox's adapter. Returns the draft id. */
  draft: (box: Mailbox, request: { key: string; replyTo: string }) => Promise<string>;
  /** One turn in a chat, keyed by the target id (the chat side of the waits); null until the boot has a route to send through. */
  wakeChat?: () => ((target: ChatWakeTarget) => Promise<"done" | "retry" | "gone">) | null;
  /** A card was created: the board is told. */
  onCardCreated?: (taskId: string, projectId: string) => void;
  now?: () => Date;
}

function conditionFits(rule: MailRule, box: Mailbox, message: OwedMessage, cls: string | null): boolean {
  const when = rule.condition;
  if (when.from) {
    if (!senderFits(when.from, message.from)) return false;
    if (!senderVerified(message.authResults, box.trustedAuthserv, message.from).ok) return false;
  }
  if (when.subjectContains && !message.subject.toLowerCase().includes(when.subjectContains.toLowerCase())) return false;
  if (when.messageClass && cls !== when.messageClass) return false;
  return true;
}

export function createMailRules(options: RulesOptions) {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const ledger = createMailLedger(db);

  /** The hook of the receiving round, run inside its transaction. */
  function onStored(box: Mailbox, fresh: StoredMessage[]): void {
    oweMessages(db, fresh, now(), box.rulesEnabled);
  }

  /** A reply to a mail an agent sent goes into the chat that sent it. 1 when the delivery was planned, 0 when it is not one or was planned already. */
  function routeReply(message: OwedMessage): number {
    if (!message.inReplyTo) return 0;
    const origin = ledger.originOfSent(sentIdsFor(db, message.mailbox, message.inReplyTo));
    return origin && planRow(db, { id: REPLY_RULE_ID, name: "Reply to a sent mail" }, message, 0, "chat", origin.sessionKey, now()) ? 1 : 0;
  }

  async function lookAt(message: OwedMessage): Promise<number> {
    const box = options.mailboxes().find((candidate) => candidate.name === message.mailbox);
    // A mailbox that is gone, or a message of ours: nothing is done, and the message is not owed any more.
    if (!box || message.own) return 0;
    let planned = routeReply(message);
    // A mailbox whose rules were switched off gets no rule looked at.
    if (!box.rulesEnabled) return planned;
    const rules = listRules(db, box.name).filter((rule) => rule.enabled);
    let cls: string | null | undefined;
    for (const rule of rules) {
      if (rule.condition.messageClass && cls === undefined) {
        const classes = [...new Set(rules.map((candidate) => candidate.condition.messageClass).filter((c): c is string => !!c))];
        cls = skipsModel(message) ? null : await options.classify(box, message, classes);
        // A reply to a mail the owner wrote is never suspicious: it stays an ordinary important mail.
        if (cls === "suspicious" && answersOwnMail(db, message.mailbox, message.inReplyTo)) cls = "important";
      }
      if (!conditionFits(rule, box, message, cls ?? null)) continue;
      rule.actions.forEach((_, index) => { if (planAction(db, rule, message, index, now())) planned++; });
      if (rule.stop) break;
    }
    return planned;
  }

  /** The brief the owner wrote in the rule that planned this action; the reply route has none. */
  function briefOf(row: RuleActionRow): string | undefined {
    const action = listRules(db, row.mailbox).find((candidate) => candidate.id === row.ruleId)?.actions[row.actionIndex];
    return action?.kind === "chat" ? action.brief : undefined;
  }

  async function perform(row: RuleActionRow): Promise<"done" | "retry" | { failed: string }> {
    const box = options.mailboxes().find((candidate) => candidate.name === row.mailbox);
    if (row.kind === "alert") {
      const verdict = options.alert({
        subject: `mail:${row.mailbox}`, scope: `mail-rule:${row.id}`, title: `Mail on ${row.mailbox}: ${row.ruleName}`,
        body: `A message from ${row.sender.slice(0, 120)} matched the rule "${row.ruleName}".`,
      });
      return verdict === "quiet" ? "retry" : "done";
    }
    if (row.kind === "card") {
      const text = cardText(row);
      const task = options.svc.create({
        projectId: row.param ?? "", text: text.title, description: text.description, status: "backlog",
        idempotencyKey: `mail-rule-action:${row.id}`, createdSource: "mail rule",
      });
      options.onCardCreated?.(task.id, row.param ?? "");
      return "done";
    }
    if (row.kind === "chat") {
      const facts = messageFacts(db, row.messageRowId);
      if (!facts) return { failed: "the message is not stored any more" };
      const wake = options.wakeChat?.();
      if (!wake) return "retry";
      const reason = row.ruleId === REPLY_RULE_ID ? { replyTo: facts.inReplyTo ?? "" } : { rule: row.ruleName };
      const verified = !!box && senderVerified(facts.authResults, box.trustedAuthserv, facts.from).ok;
      const wakeText = chatMailText({ reason, mailbox: facts.mailbox, from: facts.from, subject: facts.subject, receivedAt: facts.receivedAt, messageId: facts.providerId, snippet: facts.snippet, verified, brief: briefOf(row) });
      const verdict = await wake({ id: `mail-rule-action:${row.id}`, ownerId: row.param ?? "", wakeText });
      return verdict === "gone" ? { failed: "the chat is closed or gone" } : verdict;
    }
    if (!box?.adapter?.canDraft) return { failed: "the adapter cannot prepare drafts" };
    await options.draft(box, { key: `mail-rule-action:${row.id}`, replyTo: row.providerId });
    return "done";
  }

  /** One round. Never throws: what fails stays for the next round, or is closed as failed with its reason. */
  async function sweep(): Promise<{ looked: number; planned: number; done: number; failed: number }> {
    const out = { looked: 0, planned: 0, done: 0, failed: 0 };
    for (const message of owedMessages(db)) {
      try { out.planned += await lookAt(message); } catch (error) { console.warn("[mail-rules] look failed:", error); continue; }
      clearOwed(db, message.rowId);
      out.looked++;
    }
    for (const row of pendingActions(db)) {
      let verdict: Awaited<ReturnType<typeof perform>>;
      try { verdict = await perform(row); } catch (error) { verdict = { failed: error instanceof Error ? error.message : String(error) }; }
      if (verdict === "retry") continue;
      if (verdict === "done") { if (closeAction(db, row.id, "done", null, now())) out.done++; }
      else if (closeAction(db, row.id, "failed", verdict.failed, now())) out.failed++;
    }
    return out;
  }

  const beat = createBeat(sweep, "mail-rules", BEAT_MS);
  return {
    onStored,
    sweep,
    start: beat.start,
    stop: beat.stop,
  };
}

export type MailRules = ReturnType<typeof createMailRules>;
