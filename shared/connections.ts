/**
 * THE CONNECTIONS REGISTRY, as both sides see it (card 3f468723).
 *
 * One list of every access the system depends on (a browser session per site,
 * a CLI token, an OAuth grant). Nothing here names an account: a row is a name,
 * a way to ask "is it still valid" and a way to renew it. The secrets stay
 * where they live; this list only holds commands and a state.
 */
export type ConnectionKind = "browser-session" | "cli-token" | "oauth";

export type ConnectionStatus =
  /** The check passed and nothing expires within the early-renewal window. */
  | "valid"
  /** The check passed and reported an expiry date. */
  | "expiring"
  /** The check failed and the renewal has not (yet) recovered it. */
  | "expired"
  /** Renewal failed twice in a row: only a person can fix it. */
  | "needs-person"
  /** Never checked yet. */
  | "unknown";

export interface ConnectionRow {
  id: string;
  name: string;
  kind: ConnectionKind;
  /** argv, no shell. Exit 0 = valid. Stdout may carry `{"expiresAt":"<ISO>"}`. */
  checkCommand: string[];
  /** argv, no shell. Run by the round, never by an agent. */
  renewCommand: string[];
  /** Who depends on it, free text ("usage reader", "every topic"). */
  usedBy: string;
  status: ConnectionStatus;
  expiresAt: string | null;
  lastCheckAt: string | null;
  lastRenewAt: string | null;
  /** Consecutive rounds that ended with the check still failing. */
  failedRounds: number;
}

/** Renew ahead of time when the expiry is closer than this. */
export const CONNECTION_EARLY_RENEW_MS = 24 * 60 * 60 * 1000;
/** Renew at least this often even when nothing is due: unused tokens get revoked. */
export const CONNECTION_MAX_RENEW_AGE_MS = 24 * 60 * 60 * 1000;
/** How often the round runs. */
export const CONNECTION_ROUND_MS = 15 * 60 * 1000;
