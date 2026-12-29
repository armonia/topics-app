/**
 * THE WAKE OF A CHAT (rule P4): one turn, keyed by the wait id, marked as the machine's.
 *
 * The request goes through the chat route of this process, the way the wake at
 * the end of a command does (`lib/process-exit-wake.ts`), once the session has
 * no turn in flight. The key is the durable one of the route
 * (`x-idempotency-key`, written on the user row): a restart between the turn
 * and the mark `delivered` sends the wake again and the route answers
 * `duplicate_message`, which is the proof the turn already exists. The row is
 * marked as the board's words (`cardOutcome`), so the transcript never shows a
 * person saying it.
 */
import { internalRequest } from "../../lib/abort-cause";
import type { MailWait } from "./store";
import { sharedTurnCeiling } from "../../services/turn-ceiling";
import { BUSY_RETRY_MS, sleep } from "../../lib/unref-sleep";

type ChatRoute = (req: Request, url: URL, pathname: string, method: string) => Response | null | Promise<Response | null>;

const END_GRACE_MS = 20_000;
export const MAIL_WAKE_KEY_PREFIX = "mail-wait:";
type Verdict = "done" | "retry" | "gone";

export interface ChatWakeDeps {
  route: ChatRoute;
  /** A turn in flight on the session. */
  isBusy(sessionKey: string): boolean;
  /** False when the chat is archived or gone. */
  chatOpen(sessionKey: string): boolean;
  /** True while the chat's provider is held: the wake waits for the hold to lift. */
  providerHeld?(sessionKey: string): boolean;
  log?: (message: string) => void;
  pollMs?: number;
  now?: () => number;
}

/** What a wake needs of its subject: the key it is delivered under, the chat, the words. A wait and a rule action both fit. */
export type ChatWakeTarget = Pick<MailWait, "id" | "ownerId" | "wakeText">;

export function chatWake(deps: ChatWakeDeps): (wait: ChatWakeTarget) => Promise<Verdict> {
  /** Wakes waiting their place under the machine ceiling, and how they ended. The wait stays owed meanwhile. */
  const inLine = new Map<string, { verdict?: Verdict }>();
  /** Wakes the route turned away as busy, and until when they are not posted again: the sweeps come every few seconds. */
  const notBefore = new Map<string, number>();
  const now = deps.now ?? Date.now;
  const send = async (wait: ChatWakeTarget): Promise<Verdict> => {
    const sessionKey = wait.ownerId;
    if (!deps.chatOpen(sessionKey)) return "gone";
    if (deps.isBusy(sessionKey) || deps.providerHeld?.(sessionKey)) return "retry";
    const url = new URL("http://localhost/api/chat");
    const resp = await deps.route(
      internalRequest(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-idempotency-key": `${MAIL_WAKE_KEY_PREFIX}${wait.id}` },
        body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: wait.wakeText ?? "" }], cardOutcome: true }),
      }),
      url, "/api/chat", "POST",
    );
    if (resp?.status === 409) {
      const code = ((await resp.json().catch(() => null)) as { code?: unknown } | null)?.code;
      if (code === "duplicate_message") return "done";
      if (code === "stream_in_flight") {
        for (const [id, until] of notBefore) if (until <= now()) notBefore.delete(id);
        notBefore.set(wait.id, now() + BUSY_RETRY_MS);
        return "retry";
      }
      deps.log?.(`${wait.id}: the chat route answered 409 ${String(code ?? "without a code")}`);
      return "retry";
    }
    if (!resp?.ok) {
      deps.log?.(`${wait.id}: the chat route answered ${resp?.status ?? "nothing"}`);
      return "retry";
    }
    // The turn runs inside the stream: read it to its end so the next wake of the session waits for it.
    if (resp.body) {
      const reader = resp.body.getReader();
      let read = reader.read();
      let freeSince: number | null = null;
      for (;;) {
        const step = await Promise.race([read, sleep(deps.pollMs ?? 500).then(() => null)]);
        if (step?.done) break;
        if (step) read = reader.read();
        if (deps.isBusy(sessionKey)) { freeSince = null; continue; }
        // A stream left open after its turn ended: the session free for the grace is the end.
        freeSince ??= Date.now();
        if (Date.now() - freeSince >= END_GRACE_MS) { void reader.cancel().catch(() => {}); break; }
      }
    }
    return "done";
  };
  // The sweeps that call this are serial: waiting here would stop every other wake behind it.
  return async (wait) => {
    const parked = inLine.get(wait.id);
    if (parked) {
      if (!parked.verdict) return "retry";
      inLine.delete(wait.id);
      return parked.verdict;
    }
    // Before the ceiling: a wake that is not going to be posted must not take a place on the machine.
    if (now() < (notBefore.get(wait.id) ?? 0) && deps.chatOpen(wait.ownerId)) return "retry";
    notBefore.delete(wait.id);
    const ceiling = sharedTurnCeiling();
    if (!ceiling || !deps.chatOpen(wait.ownerId) || deps.isBusy(wait.ownerId) || ceiling.tryAdmit(wait.ownerId)) return send(wait);
    const entry: { verdict?: Verdict } = {};
    inLine.set(wait.id, entry);
    void ceiling.admit(wait.ownerId)
      .then(() => send(wait))
      .then((verdict) => { entry.verdict = verdict; })
      .catch((err) => { inLine.delete(wait.id); deps.log?.(`${wait.id}: ${err instanceof Error ? err.message : String(err)}`); });
    return "retry";
  };
}
