/**
 * Mail rules as the Settings panel reads them: the shapes `/api/mail-rules`
 * answers with, and the small pure helpers the panel draws from. The actions
 * are the closed list the server accepts: alert, card, draft, chat. There is no
 * "send" and the panel has no way to ask for one.
 */

export type MailRuleAction = { kind: 'alert' } | { kind: 'card'; projectId: string } | { kind: 'draft' } | { kind: 'chat'; sessionKey: string };

export interface MailRuleCondition {
  from?: string;
  subjectContains?: string;
  messageClass?: string;
}

export interface MailRuleView {
  id: string;
  mailbox: string;
  /** 1-based place in the order of its mailbox. */
  position: number;
  name: string;
  condition: MailRuleCondition;
  actions: MailRuleAction[];
  stop: boolean;
  enabled: boolean;
  createdAt: string;
}

export interface MailRuleMailbox {
  name: string;
  canDraft: boolean;
  hasModel: boolean;
}

export interface MailRuleActionRow {
  id: number;
  ruleId: string;
  ruleName: string;
  mailbox: string;
  sender: string;
  providerId: string;
  kind: MailRuleAction['kind'];
  status: 'pending' | 'done' | 'failed';
  detail: string | null;
  createdAt: string;
  doneAt: string | null;
}

/** The rules of one mailbox, in the order the server runs them. */
export function rulesByMailbox(rules: readonly MailRuleView[]): Array<{ mailbox: string; rules: MailRuleView[] }> {
  const groups = new Map<string, MailRuleView[]>();
  for (const rule of rules) {
    const list = groups.get(rule.mailbox);
    if (list) list.push(rule);
    else groups.set(rule.mailbox, [rule]);
  }
  return [...groups].map(([mailbox, list]) => ({ mailbox, rules: list.sort((a, b) => a.position - b.position) }));
}

/** The condition as short parts to show side by side: `from x`, `subject y`, `class z`. */
export function conditionParts(condition: MailRuleCondition): Array<{ field: 'from' | 'subject' | 'class'; value: string }> {
  const parts: Array<{ field: 'from' | 'subject' | 'class'; value: string }> = [];
  if (condition.from) parts.push({ field: 'from', value: condition.from });
  if (condition.subjectContains) parts.push({ field: 'subject', value: condition.subjectContains });
  if (condition.messageClass) parts.push({ field: 'class', value: condition.messageClass });
  return parts;
}

/** Where a rule goes when moved one place up (-1) or down (+1); null at the edge. */
export function movedPosition(rule: MailRuleView, siblings: number, direction: -1 | 1): number | null {
  const next = rule.position + direction;
  return next < 1 || next > siblings ? null : next;
}

/** The sentence the server gave when it refused a rule, else the status text. */
export function refusalMessage(err: unknown, fallback: string): string {
  const message = err instanceof Error ? err.message : '';
  return message && message !== 'refused' ? message : fallback;
}
