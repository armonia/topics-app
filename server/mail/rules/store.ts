/** The tables of the rules (rule P9): the rules, the messages they still owe a look, and the history of the actions. */
import type { Database } from "bun:sqlite";
import { sessionKeyOfBridgeThread } from "../../services/bridge-topic-map";
import { isWholeAddress, type Mailbox } from "../../../scripts/mail-adapters/lib/mailboxes";
import type { StoredMessage } from "../inbox/store";
import { ACTION_KINDS, RuleRefused, type ActionStatus, type MailRule, type RuleAction, type RuleActionRow, type RuleCondition } from "./types";

export const MAX_RULES_PER_MAILBOX = 50;
const NAME_MAX = 80;
const TEXT_MAX = 200;

const text = (value: unknown, max = TEXT_MAX) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** Checks a rule against the mailbox it is for. Everything the rule could not do later is refused here, by name. */
export function validateRule(input: unknown, boxes: Mailbox[]): { box: Mailbox; name: string; condition: RuleCondition; actions: RuleAction[]; stop: boolean; enabled: boolean } {
  if (!input || typeof input !== "object") throw new RuleRefused("the rule is not an object");
  const raw = input as Record<string, unknown>;
  const box = boxes.find((candidate) => candidate.name === text(raw.mailbox));
  if (!box) throw new RuleRefused(`the mailbox "${text(raw.mailbox)}" is not declared`);
  if (!box.rulesEnabled) throw new RuleRefused(`the rules of mailbox "${box.name}" are switched off`);
  const name = text(raw.name, NAME_MAX);
  if (!name) throw new RuleRefused("the rule has no name");

  const when = (raw.condition && typeof raw.condition === "object" ? raw.condition : {}) as Record<string, unknown>;
  const condition: RuleCondition = {};
  if (text(when.from)) condition.from = text(when.from).toLowerCase();
  if (box.pec && condition.from && !isWholeAddress(condition.from)) {
    throw new RuleRefused(`mailbox "${box.name}" is a PEC mailbox: its domains are shared, so the sender must be a whole address`);
  }
  if (text(when.subjectContains)) condition.subjectContains = text(when.subjectContains);
  if (text(when.messageClass)) condition.messageClass = text(when.messageClass, 40).toLowerCase();
  if (!Object.keys(condition).length) throw new RuleRefused("the rule has no condition: it would act on every message");
  if (condition.messageClass && !box.classifier) {
    throw new RuleRefused(`mailbox "${box.name}" has no model configured: a condition on the class of a message cannot be saved`);
  }

  if (!Array.isArray(raw.actions) || !raw.actions.length) throw new RuleRefused("the rule has no action");
  const actions: RuleAction[] = raw.actions.map((entry): RuleAction => {
    const item = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const kind = item.kind;
    if (!(ACTION_KINDS as readonly unknown[]).includes(kind)) throw new RuleRefused(`the action "${String(kind)}" does not exist: a rule can only alert, open a card, prepare a draft or deliver the mail into a chat`);
    if (kind === "card") {
      const projectId = text(item.projectId, 120);
      if (!projectId) throw new RuleRefused("the card action needs the project the card goes to");
      return { kind: "card", projectId };
    }
    if (kind === "draft") {
      if (!box.adapter?.canDraft) throw new RuleRefused(`the adapter of mailbox "${box.name}" cannot prepare drafts`);
      return { kind: "draft" };
    }
    if (kind === "chat") {
      // `topic` names the destination: a chat key, or the id of a Discord thread the bridge maps to a topic.
      const named = text(item.topic, 200) || text(item.sessionKey, 200);
      if (!named) throw new RuleRefused("the chat action needs the chat the mail goes to");
      const mapped = sessionKeyOfBridgeThread(named);
      // A bare Discord id the bridge does not map is a typo or a stale thread: it would save a chat key nobody answers on.
      if (!mapped && /^\d{5,}$/.test(named)) throw new RuleRefused(`the Discord id ${named} is not mapped to any topic by the bridge`);
      const sessionKey = mapped ?? named;
      const brief = text(item.brief, 1000);
      return brief ? { kind: "chat", sessionKey, brief } : { kind: "chat", sessionKey };
    }
    return { kind: "alert" };
  });
  return { box, name, condition, actions, stop: raw.stop === true, enabled: raw.enabled !== false };
}

interface RuleRow { id: string; mailbox: string; position: number; name: string; condition: string; actions: string; stop: number; enabled: number; created_at: string }
const toRule = (r: RuleRow): MailRule => ({
  id: r.id, mailbox: r.mailbox, position: r.position, name: r.name, condition: JSON.parse(r.condition) as RuleCondition,
  actions: JSON.parse(r.actions) as RuleAction[], stop: r.stop === 1, enabled: r.enabled === 1, createdAt: r.created_at,
});

export function listRules(db: Database, mailbox?: string): MailRule[] {
  const rows = (mailbox
    ? db.query("SELECT * FROM mail_rules WHERE mailbox = ? ORDER BY position, created_at, id").all(mailbox)
    : db.query("SELECT * FROM mail_rules ORDER BY mailbox, position, created_at, id").all()) as RuleRow[];
  return rows.map(toRule);
}

export function createRule(db: Database, id: string, input: unknown, boxes: Mailbox[], now: Date): MailRule {
  const checked = validateRule(input, boxes);
  const count = (db.query("SELECT COUNT(*) AS n FROM mail_rules WHERE mailbox = ?").get(checked.box.name) as { n: number }).n;
  if (count >= MAX_RULES_PER_MAILBOX) throw new RuleRefused(`mailbox "${checked.box.name}" already has ${MAX_RULES_PER_MAILBOX} rules`);
  const position = (db.query("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM mail_rules WHERE mailbox = ?").get(checked.box.name) as { p: number }).p;
  db.prepare("INSERT INTO mail_rules (id, mailbox, position, name, condition, actions, stop, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, checked.box.name, position, checked.name, JSON.stringify(checked.condition), JSON.stringify(checked.actions), checked.stop ? 1 : 0, checked.enabled ? 1 : 0, now.toISOString());
  return listRules(db).find((rule) => rule.id === id)!;
}

export function updateRule(db: Database, id: string, input: unknown, boxes: Mailbox[]): MailRule | null {
  const current = listRules(db).find((rule) => rule.id === id);
  if (!current) return null;
  const merged = { ...current, ...(input && typeof input === "object" ? input : {}), mailbox: current.mailbox };
  const checked = validateRule(merged, boxes);
  db.prepare("UPDATE mail_rules SET name = ?, condition = ?, actions = ?, stop = ?, enabled = ? WHERE id = ?")
    .run(checked.name, JSON.stringify(checked.condition), JSON.stringify(checked.actions), checked.stop ? 1 : 0, checked.enabled ? 1 : 0, id);
  return listRules(db).find((rule) => rule.id === id) ?? null;
}

export function removeRule(db: Database, id: string): boolean {
  return db.prepare("DELETE FROM mail_rules WHERE id = ?").run(id).changes === 1;
}

/** Moves a rule to a place in the order of its mailbox (1 = first). */
export function moveRule(db: Database, id: string, position: number): boolean {
  const rule = listRules(db).find((candidate) => candidate.id === id);
  if (!rule) return false;
  const others = listRules(db, rule.mailbox).filter((candidate) => candidate.id !== id);
  others.splice(Math.max(0, Math.min(others.length, position - 1)), 0, rule);
  const update = db.prepare("UPDATE mail_rules SET position = ? WHERE id = ?");
  db.transaction(() => { others.forEach((item, index) => update.run(index + 1, item.id)); })();
  return true;
}

// ---- messages owed to the rules ------------------------------------------------------------------------------

/**
 * Runs in the transaction of the receiving round: a message of the mailbox is owed a look. A sent-by-us message is not.
 * A mailbox with its rules off still owes the look to a message that answers another (`inReplyTo`): it may be the
 * reply to a mail an agent sent, and that goes to its chat whatever the rules say.
 */
export function oweMessages(db: Database, fresh: StoredMessage[], now: Date, rulesEnabled = true): void {
  const insert = db.prepare("INSERT OR IGNORE INTO mail_rule_owed (message_row_id, mailbox, created_at) VALUES (?, ?, ?)");
  for (const message of fresh) if (!message.own && (rulesEnabled || message.inReplyTo)) insert.run(message.rowId, message.mailbox, now.toISOString());
}

export interface OwedMessage {
  rowId: number; mailbox: string; providerId: string; from: string; to: string[]; subject: string; snippet: string;
  /** The `Message-ID` this message answers, when it answers one. */
  inReplyTo: string | null;
  authResults: string | null; sentAt: string | null; receivedAt: string; own: boolean;
}

export function owedMessages(db: Database, limit = 50): OwedMessage[] {
  const rows = db.query(
    `SELECT m.id AS row_id, m.mailbox, m.provider_id, m.from_addr, m.to_addrs, m.subject, m.snippet, m.in_reply_to, m.auth_results, m.sent_at, m.received_at, m.own
       FROM mail_rule_owed o JOIN mail_messages m ON m.id = o.message_row_id ORDER BY o.message_row_id LIMIT ?`,
  ).all(limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    rowId: Number(r.row_id), mailbox: String(r.mailbox), providerId: String(r.provider_id), from: String(r.from_addr),
    to: JSON.parse(String(r.to_addrs ?? "[]")) as string[], subject: String(r.subject ?? ""), snippet: String(r.snippet ?? ""),
    inReplyTo: (r.in_reply_to as string | null) ?? null,
    authResults: (r.auth_results as string | null) ?? null, sentAt: (r.sent_at as string | null) ?? null, receivedAt: String(r.received_at), own: r.own === 1,
  }));
}

/**
 * The provider ids a reply to `inReplyTo` may stand for in the register of sent mail: the own message of the mailbox
 * that carries that `Message-ID` (the sent folder is read like any folder), and the value itself for an adapter
 * whose send answers with the `Message-ID`.
 */
export function sentIdsFor(db: Database, mailbox: string, inReplyTo: string): string[] {
  const rows = db.query("SELECT provider_id FROM mail_messages WHERE mailbox = ? AND own = 1 AND message_id = ?").all(mailbox, inReplyTo) as Array<{ provider_id: string }>;
  return [...rows.map((row) => row.provider_id), inReplyTo];
}

/** True when `inReplyTo` is the `Message-ID` of a mail the mailbox owner wrote (a stored own message). */
export function answersOwnMail(db: Database, mailbox: string, inReplyTo: string | null): boolean {
  return !!inReplyTo && !!db.query("SELECT 1 FROM mail_messages WHERE mailbox = ? AND own = 1 AND message_id = ? LIMIT 1").get(mailbox, inReplyTo);
}

/** What a chat delivery says about a stored message. There is no body column: the excerpt is the provider's snippet. */
export interface MessageFacts { mailbox: string; from: string; subject: string; snippet: string; receivedAt: string; providerId: string; authResults: string | null; inReplyTo: string | null }

export function messageFacts(db: Database, messageRowId: number): MessageFacts | null {
  const r = db.query("SELECT mailbox, from_addr, subject, snippet, received_at, provider_id, auth_results, in_reply_to FROM mail_messages WHERE id = ?").get(messageRowId) as Record<string, unknown> | null;
  return r ? { mailbox: String(r.mailbox), from: String(r.from_addr), subject: String(r.subject ?? ""), snippet: String(r.snippet ?? ""), receivedAt: String(r.received_at), providerId: String(r.provider_id), authResults: (r.auth_results as string | null) ?? null, inReplyTo: (r.in_reply_to as string | null) ?? null } : null;
}

export function clearOwed(db: Database, messageRowId: number): void {
  db.prepare("DELETE FROM mail_rule_owed WHERE message_row_id = ?").run(messageRowId);
}

// ---- the history of the actions ------------------------------------------------------------------------------

interface ActionRow {
  id: number; rule_id: string; rule_name: string; mailbox: string; message_row_id: number; sender: string; provider_id: string;
  action_index: number; kind: RuleAction["kind"]; param: string | null; status: ActionStatus; detail: string | null; created_at: string; done_at: string | null;
}
const toAction = (r: ActionRow): RuleActionRow => ({
  id: r.id, ruleId: r.rule_id, ruleName: r.rule_name, mailbox: r.mailbox, messageRowId: r.message_row_id, sender: r.sender, providerId: r.provider_id,
  actionIndex: r.action_index, kind: r.kind, param: r.param, status: r.status, detail: r.detail, createdAt: r.created_at, doneAt: r.done_at,
});

/** Writes the action as owed. The unique key makes a second look at the same message add nothing. */
export function planAction(
  db: Database, rule: MailRule, message: OwedMessage, actionIndex: number, now: Date,
): boolean {
  const action = rule.actions[actionIndex]!;
  const param = action.kind === "card" ? action.projectId : action.kind === "chat" ? action.sessionKey : null;
  return planRow(db, { id: rule.id, name: rule.name }, message, actionIndex, action.kind, param, now);
}

/** The same write for an action no rule of the owner holds (the reply to a sent mail): same unique key, so once. */
export function planRow(
  db: Database, rule: { id: string; name: string }, message: OwedMessage, actionIndex: number, kind: RuleAction["kind"], param: string | null, now: Date,
): boolean {
  return db.prepare(
    `INSERT INTO mail_rule_actions (rule_id, rule_name, mailbox, message_row_id, sender, provider_id, action_index, kind, param, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(rule_id, message_row_id, action_index) DO NOTHING`,
  ).run(rule.id, rule.name, message.mailbox, message.rowId, message.from.slice(0, 200), message.providerId, actionIndex, kind, param, now.toISOString()).changes === 1;
}

export function pendingActions(db: Database, limit = 100): RuleActionRow[] {
  return (db.query("SELECT * FROM mail_rule_actions WHERE status = 'pending' ORDER BY id LIMIT ?").all(limit) as ActionRow[]).map(toAction);
}

/** Closes an action. Conditional on `pending`: of two closers only one wins. */
export function closeAction(db: Database, id: number, status: "done" | "failed", detail: string | null, now: Date): boolean {
  return db.prepare("UPDATE mail_rule_actions SET status = ?, detail = ?, done_at = ? WHERE id = ? AND status = 'pending'")
    .run(status, detail?.slice(0, 300) ?? null, now.toISOString(), id).changes === 1;
}

export function actionHistory(db: Database, limit = 100): RuleActionRow[] {
  return (db.query("SELECT * FROM mail_rule_actions ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(limit, 500))) as ActionRow[]).map(toAction);
}
