/**
 * THE MACHINE CEILING AT THE CHAT ROUTE'S DOOR (`services/turn-ceiling.ts`).
 *
 * A request the server built for itself (a wake, a resume, a sub-agent's prompt)
 * waits here until it may start: nobody is holding a socket open for it. A
 * request from outside (an agent's `send_chat_message`, a channel) is answered
 * at once with `held` and sent again when its turn comes, as a paused project
 * does: an HTTP call left without bytes for minutes is cut by the server.
 */
import { sharedTurnCeiling, type TurnCeiling } from "../services/turn-ceiling";

const waiting = new Set<string>();

/** True when the request was parked: the route answers 202 and starts nothing. */
export async function holdAtCeiling(input: {
  ceiling: TurnCeiling | null;
  sessionKey: string;
  internal: boolean;
  /** Identifies a message, so a repeated send is parked once. */
  key: string;
  resend: () => Promise<void>;
}): Promise<boolean> {
  const { ceiling, sessionKey, internal } = input;
  if (!ceiling || ceiling.tryAdmit(sessionKey)) return false;
  if (internal) {
    await ceiling.admit(sessionKey);
    return false;
  }
  const parked = `${sessionKey}\u0000${input.key}`;
  if (!waiting.has(parked)) {
    waiting.add(parked);
    void ceiling.admit(sessionKey)
      .then(input.resend)
      .catch((err) => console.warn(`[turn-ceiling] the held turn of ${sessionKey} did not start:`, err))
      .finally(() => waiting.delete(parked));
  }
  return true;
}

/** Waits for a place if there is none; `onWait` runs first. True when it had to wait. */
export async function waitPlace(sessionKey: string, onWait: () => void): Promise<boolean> {
  const ceiling = sharedTurnCeiling();
  if (!ceiling || ceiling.tryAdmit(sessionKey)) return false;
  onWait();
  await ceiling.admit(sessionKey);
  return true;
}
