/**
 * THE CONNECTIONS REGISTRY, as both sides see it (card 3f468723).
 *
 * One list of every access the system depends on (a browser session per site,
 * a CLI token, an OAuth grant). Nothing here names an account: a row is a name,
 * a way to ask "is it still valid" and a way to renew it. The secrets stay
 * where they live; this list only holds commands and a state.
 */
export type AccessKind = "browser-session" | "cli-token" | "oauth";

export type AccessStatus =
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
  kind: AccessKind;
  /** argv, no shell. Exit 0 = valid. Stdout may carry `{"expiresAt":"<ISO>"}`. */
  checkCommand: string[];
  /** argv, no shell. Run by the round, never by an agent. */
  renewCommand: string[];
  /** Who depends on it, free text ("usage reader", "every topic"). */
  usedBy: string;
  status: AccessStatus;
  expiresAt: string | null;
  lastCheckAt: string | null;
  lastRenewAt: string | null;
  /** Consecutive rounds that ended with the check still failing. */
  failedRounds: number;
  /**
   * Optional label of the account the access belongs to, shown to the person
   * when only they can renew it (CONN-05). A label, never a secret.
   */
  account?: string;
  /**
   * browser-session only: the site (registrable domain, e.g. "example.com")
   * whose cookies may be shared across every topic while this check passes.
   */
  site?: string;
}

/** A row as the list shows it: the commands stay on the server. */
export type PublicConnection = Omit<ConnectionRow, "checkCommand" | "renewCommand">;

/** Renew ahead of time when the expiry is closer than this. */
export const CONNECTION_EARLY_RENEW_MS = 24 * 60 * 60 * 1000;
/** Renew at least this often even when nothing is due: unused tokens get revoked. */
export const CONNECTION_MAX_RENEW_AGE_MS = 24 * 60 * 60 * 1000;
/** How often the round runs. */
export const CONNECTION_ROUND_MS = 15 * 60 * 1000;

/** Where a request to the person stands (CONN-05). */
export type ConnectionRequestStatus = "pending" | "approved" | "refused" | "resolved-by-recovery";

/** A connection only the person can fix, waiting for their answer (CONN-05). */
export interface ConnectionRequest {
  id: string;
  connectionId: string;
  /** The connection's name, as the person reads it. */
  service: string;
  /** The account label of the row, when it has one. */
  account: string | null;
  status: ConnectionRequestStatus;
  createdAt: string;
  resolvedAt: string | null;
}

/** The person's two answers. Switching to another account is not offered: nothing could carry it out. */
export type ConnectionAnswer = "approve" | "refuse";
