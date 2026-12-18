/**
 * THE WAIT AS A PERSON READS IT (rule P6): who it waits for, on which mailbox, since when, until when, and whether it
 * can still be answered. Pure: the service hands in the mailbox facts, so the states are testable without a database.
 */
import type { InboxState } from "../inbox/store";
import type { MailWait } from "./store";

/** `ok` waits normally; the other three are the states the screens name. */
export type WaitHealth = "ok" | "noMailbox" | "lastReadFailed" | "expired";

export interface WaitView {
  id: string;
  ownerKind: MailWait["ownerKind"];
  ownerId: string;
  mailbox: string;
  from: string;
  subjectContains: string | null;
  since: string;
  expiresAt: string;
  status: MailWait["status"];
  health: WaitHealth;
  /** The mailbox's last read error, short, only for `lastReadFailed`. */
  error: string | null;
  failures: number;
}

export interface MailboxFacts { readable: boolean; state: InboxState }

const SHORT_ERROR = 140;

export function describeWaits(waits: MailWait[], facts: (mailbox: string) => MailboxFacts): WaitView[] {
  return waits.map((wait) => {
    const view: WaitView = {
      id: wait.id, ownerKind: wait.ownerKind, ownerId: wait.ownerId, mailbox: wait.mailbox, from: wait.fromMatch,
      subjectContains: wait.subjectContains, since: wait.since, expiresAt: wait.expiresAt, status: wait.status,
      health: "ok", error: null, failures: 0,
    };
    if (wait.status === "expired") return { ...view, health: "expired" };
    const box = facts(wait.mailbox);
    if (!box.readable) return { ...view, health: "noMailbox" };
    if (box.state.failures > 0 && box.state.lastError) {
      return { ...view, health: "lastReadFailed", error: box.state.lastError.replace(/\s+/g, " ").slice(0, SHORT_ERROR), failures: box.state.failures };
    }
    return view;
  });
}
