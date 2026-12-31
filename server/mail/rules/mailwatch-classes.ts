/**
 * THE IMPORTANCE CLASSES OF THE OLD MAIL WATCHER, AS RULES (change `posta-in-tempo-reale`, step 7).
 *
 * Each alerting class becomes one rule on the cheap-model classifier with the `alert` action, so the owner is told
 * once per message through the same path as every other rule. Archiving, standard replies, outreach and the
 * chat-channel classes stay outside (see the "out of scope" section in the change).
 */
import type { Database } from "bun:sqlite";
import type { Mailbox } from "../../../scripts/mail-adapters/lib/mailboxes";
import { createRule, listRules } from "./store";
import type { MailRule } from "./types";

/**
 * The classes seeded as owner notices. `suspicious` carries the warning in the notice title. `confirmation_doubt`
 * is a confirmation the model is unsure about, `unexpected_registration` an account sign-up nobody expected: the
 * classifier command answers `null` for a confirmation it is sure of and for an expected registration (it owns the
 * list of expected ones). Closing reminders, resource, offer and application stay outside (see the parity list).
 */
export const MAILWATCH_CLASSES = ["important", "suspicious", "confirmation_doubt", "unexpected_registration"] as const;
export type MailwatchClass = (typeof MAILWATCH_CLASSES)[number];

/** The rule name is the notice title, so the warning leads it. */
const RULE_NAMES: Record<MailwatchClass, string> = {
  important: "Class: important",
  suspicious: "SUSPICIOUS, do not open links or attachments",
  confirmation_doubt: "Class: confirmation in doubt",
  unexpected_registration: "Class: unexpected registration",
};

/** The id a seeded rule gets: stable, so seeding twice finds the rule instead of duplicating it. */
export const classRuleId = (mailbox: string, cls: MailwatchClass) => `mailwatch-class-${cls}-${mailbox}`;

/** The rules for one mailbox, in the order the classes are listed. Nothing stops the walk: a mail has one class. */
export function mailwatchClassRules(mailbox: string) {
  return MAILWATCH_CLASSES.map((cls) => ({
    mailbox, name: RULE_NAMES[cls], condition: { messageClass: cls }, actions: [{ kind: "alert" }], stop: false,
  }));
}

/**
 * Creates the class rules a mailbox does not have yet. A mailbox with no model, or with its rules off, gets none
 * (a class condition cannot be saved there). Returns the ids it created.
 */
export function seedMailwatchClasses(db: Database, box: Mailbox, now: Date): string[] {
  if (!box.rulesEnabled || !box.classifier) return [];
  const have = new Set(listRules(db, box.name).map((rule: MailRule) => rule.id));
  const created: string[] = [];
  for (const [index, input] of mailwatchClassRules(box.name).entries()) {
    const id = classRuleId(box.name, MAILWATCH_CLASSES[index]!);
    if (have.has(id)) continue;
    createRule(db, id, input, [box], now);
    created.push(id);
  }
  return created;
}
