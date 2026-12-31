/** Builds the rules on the app's own parts and starts their round. A mailbox with its rules switched off is never looked at. */
import type { Database } from "bun:sqlite";
import type { OwnerAlert } from "../../schedule/deliver/owner-alert";
import type { TaskService } from "../../services/tasks";
import { commandDraft } from "../../../scripts/mail-adapters/lib/contract";
import { currentMailboxes } from "../inbox/wiring";
import type { ChatWakeTarget } from "../waits/chat-wake";
import { commandClassifier } from "./classify";
import { createMailRules } from "./engine";
import { quietSkip } from "../../../scripts/lib/db/quiet-mode";

export interface RulesWiring {
  db: Database;
  svc: Pick<TaskService, "create">;
  alert: OwnerAlert;
  now: () => Date;
  onCardCreated: (taskId: string, projectId: string) => void;
  /** The chat side, as the waits have it; unset until the boot has a route to send through. */
  wakeChat: () => ((target: ChatWakeTarget) => Promise<"done" | "retry" | "gone">) | null;
}

export function startMailRules(w: RulesWiring) {
  const rules = createMailRules({
    db: w.db, now: w.now, svc: w.svc, mailboxes: currentMailboxes, classify: commandClassifier(), onCardCreated: w.onCardCreated, wakeChat: w.wakeChat,
    alert: (request) => w.alert({ subject: request.subject, scope: request.scope, title: request.title, body: request.body }),
    draft: (box, request) => commandDraft(box)(request),
  });
  // Quiet mode builds the service (routes read it) but arms no round.
  if (!quietSkip("mail rules (classifier and owner alerts)")) rules.start();
  return rules;
}
