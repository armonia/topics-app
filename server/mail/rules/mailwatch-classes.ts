/**
 * THE IMPORTANCE CLASSES OF THE OLD MAIL WATCHER, AS RULES (change `posta-in-tempo-reale`, step 7).
 *
 * Each alerting class becomes one rule on the cheap-model classifier with the `alert` action, so the owner is told
 * once per message through the same path as every other rule. Archiving, standard replies, outreach and the
 * chat-channel classes stay outside (see the "out of scope" section in the change).
 */
import type { Database } from "bun:sqlite";
import type { Mailbox } from "../inbox/mailboxes";
import { createRule, listRules } from "./store";
import type { MailRule } from "./types";

/**
 * The only class seeded as an owner notice. The old watcher's other classes are not ported as alerts: a confirmation
 * closes reminders (and alerts only when in doubt), resource, offer and application go to a chat channel or a standard
 * reply. The parity list says which of these are real gaps.
 */
export const MAILWATCH_CLASSES = ["important"] as const;
export type MailwatchClass = (typeof MAILWATCH_CLASSES)[number];

/** The id a seeded rule gets: stable, so seeding twice finds the rule instead of duplicating it. */
export const classRuleId = (mailbox: string, cls: MailwatchClass) => `mailwatch-class-${cls}-${mailbox}`;

/** The rules for one mailbox, in the order the classes are listed. Nothing stops the walk: a mail has one class. */
export function mailwatchClassRules(mailbox: string) {
  return MAILWATCH_CLASSES.map((cls) => ({
    mailbox, name: `Class: ${cls}`, condition: { messageClass: cls }, actions: [{ kind: "alert" }], stop: false,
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
