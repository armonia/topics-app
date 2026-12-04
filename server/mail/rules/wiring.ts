/** Builds the rules on the app's own parts and starts their round. A mailbox with its rules switched off is never looked at. */
import type { Database } from "bun:sqlite";
import type { OwnerAlert } from "../../schedule/deliver/owner-alert";
import type { TaskService } from "../../services/tasks";
import { commandDraft } from "../inbox/contract";
import { currentMailboxes } from "../inbox/wiring";
import { commandClassifier } from "./classify";
import { createMailRules } from "./engine";

export interface RulesWiring {
  db: Database;
  svc: Pick<TaskService, "create">;
  alert: OwnerAlert;
  now: () => Date;
  onCardCreated: (taskId: string, projectId: string) => void;
}

export function startMailRules(w: RulesWiring) {
  const rules = createMailRules({
    db: w.db, now: w.now, svc: w.svc, mailboxes: currentMailboxes, classify: commandClassifier(), onCardCreated: w.onCardCreated,
    alert: (request) => w.alert({ subject: request.subject, scope: request.scope, title: request.title, body: request.body }),
    draft: (box, request) => commandDraft(box)(request),
  });
  rules.start();
  return rules;
}
