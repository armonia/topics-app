/**
 * THE FILTER BEFORE THE MODEL (parity with the old watcher, change `posta-in-tempo-reale`, step 8).
 *
 * Automatic senders never reach the model, so they can never raise a notice; a subject that reports a critical
 * service event is the exception, it always reaches the model and the request says so.
 */
import type { OwedMessage } from "./store";

const AUTOMATIC_SENDER = /no-?reply|notifications?@|mailer-daemon|donotreply|do-not-reply/i;
const CRITICAL_SUBJECT = new RegExp(
  String.raw`\b(?:limits?|quotas?|allowance|exceeded|used all|suspend\w*|paus(?:ed|ing)|suspension|sospe[sn]\w*|` + // allow-italian: subjects arrive in either language
  String.raw`deactivat\w*|disattiv\w*|esaurit\w*|payment (?:failed|declined)|pagamento (?:non riuscito|rifiutato))\b`, "i",
);

export const isCriticalSubject = (subject: string) => CRITICAL_SUBJECT.test(subject);

/** True when the message must not be sent to the model at all. */
export function skipsModel(message: Pick<OwedMessage, "from" | "subject">): boolean {
  return AUTOMATIC_SENDER.test(message.from) && !isCriticalSubject(message.subject);
}
