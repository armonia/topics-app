/**
 * Quota resets per account (HUBBR-23): the wire between the server and the
 * view. The figures are the hub's `resetCredits` of `/api/overview`, the same
 * ones the tray draws.
 */

export interface AccountResets {
  provider: string;
  /** The hub's label of the account (an email, or the profile's name). */
  account: string;
  /** Resets still to use. An account whose plan has none is not listed at all. */
  available: number;
  /** When the first of them lapses, ms epoch; null when the hub does not say. */
  expiresAt: number | null;
}

/** Why a reset was not (or may not have been) used. */
export type ResetUseCode = 'unsupported' | 'none' | 'busy' | 'hub-cannot' | 'failed' | 'unknown';
