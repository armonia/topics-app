/**
 * What the chat panel and the server agree on about a send confirmation
 * (OUTBOUND-03). The expiry travels as the row's `error`, so it survives a
 * reload and reaches every screen through the events that already exist.
 */

/** The row's error once a Google confirmation lost its turn. Stored, not shown: the client translates it. */
export const CONFIRM_EXPIRED_ERROR = "Scaduta, non è partito niente"; // allow-italian: stored on the row and compared by value

/** The one answer that sends. */
export const CONFIRM_LABEL = "Conferma"; // allow-italian: the answer the client and the server compare by value

/** What a confirmation row has to say about its send, if anything: it expired, or an answer stopped it. */
export function sendOutcomeOf(tc: {
  name?: unknown;
  status?: unknown;
  error?: unknown;
  askerGone?: unknown;
  userInputSchema?: unknown;
  userResponse?: unknown;
}): "expired" | "not-sent" | null {
  // The second case is a row the sweeps did not reach (left open before them).
  const closed = tc.status === "error" && tc.error === CONFIRM_EXPIRED_ERROR;
  if (isGoogleCallTool(tc.name) && (closed || (tc.status === "waiting_for_input" && tc.askerGone === true))) return "expired";
  const schema = tc.userInputSchema as { questions?: Array<{ confirmation?: boolean }> } | undefined;
  const answers = (tc.userResponse as { answers?: Record<string, unknown> } | undefined)?.answers;
  if (!answers || !schema?.questions?.some((q) => q.confirmation)) return null;
  const confirmed = Object.values(answers).some((a) => typeof a === "string" && a.trim().toLowerCase() === CONFIRM_LABEL.toLowerCase());
  return confirmed ? null : "not-sent";
}

export function isGoogleCallTool(name: unknown): boolean {
  return typeof name === "string" && (name === "google_call" || name.endsWith("__google_call"));
}

/**
 * Close a Google confirmation nobody can execute any more: the call lived in
 * the turn that died, so a late yes has nothing to start. Mails are left out on
 * purpose, their register sends them after a restart. Mutates `tc`.
 */
export function expireGoogleConfirm(tc: { name?: unknown; status?: unknown; error?: unknown; endedAt?: unknown }, now: number): boolean {
  if (tc.status !== "waiting_for_input" || !isGoogleCallTool(tc.name)) return false;
  tc.status = "error";
  tc.error = CONFIRM_EXPIRED_ERROR;
  if (tc.endedAt == null) tc.endedAt = now;
  return true;
}
