/**
 * THE SHAPE OF A RULE (rule P9).
 *
 * The actions are a closed union of three: tell the owner, open a card, prepare a draft. There is no
 * action that sends, replies or forwards, and there must never be one: `ACTION_KINDS` is the whole list,
 * the saving of a rule refuses anything else, and the type test fails to compile if a sending kind is added.
 */
export const ACTION_KINDS = ["alert", "card", "draft"] as const;

export type RuleAction =
  | { kind: "alert" }
  /** A card in the backlog of this project: it never starts by itself. */
  | { kind: "card"; projectId: string }
  /** An empty reply draft in the mailbox, only when the adapter answers `draft`. */
  | { kind: "draft" };

export interface RuleCondition {
  /** An address (`a@example.com`) or a domain (`@example.com`); the sender must also be verified as in P4. */
  from?: string;
  /** The subject contains this text, case-insensitive. */
  subjectContains?: string;
  /** The class the cheap model gives to the message: one of the words the rule asks for. */
  messageClass?: string;
}

export interface MailRule {
  id: string;
  mailbox: string;
  position: number;
  name: string;
  condition: RuleCondition;
  actions: RuleAction[];
  /** After this rule matched, the rules below it are not looked at for the same message. */
  stop: boolean;
  enabled: boolean;
  createdAt: string;
}

export type ActionStatus = "pending" | "done" | "failed";

export interface RuleActionRow {
  id: number;
  ruleId: string;
  ruleName: string;
  mailbox: string;
  messageRowId: number;
  sender: string;
  providerId: string;
  actionIndex: number;
  kind: RuleAction["kind"];
  param: string | null;
  status: ActionStatus;
  detail: string | null;
  createdAt: string;
  doneAt: string | null;
}

export class RuleRefused extends Error {}
