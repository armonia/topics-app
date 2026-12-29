/**
 * How much of the Claude week was used, and by whom: `GET /api/usage/quota?days=1|7|30`
 * (USAGE-40). One reading for the whole Usage page.
 *
 * Points: 100 is the whole week of one Claude account. They come from the quota
 * history alone (the rises the accounts really had), never from a price. The
 * four views are the same points grouped four ways, so each adds up to `total`
 * exactly, in thousandths: a call nobody can be named for has its own row, and
 * so does a rise in an hour where Topics saw no call at all.
 *
 * Windows start at the user's midnight: 1 is today, 7 is today and the six days before.
 */
export const QUOTA_USE_DAYS = [1, 7, 30] as const;
export type QuotaUseDays = (typeof QUOTA_USE_DAYS)[number];
export const QUOTA_USE_VIEWS = ["project", "account", "model", "person"] as const;
export type QuotaUseView = (typeof QUOTA_USE_VIEWS)[number];

/** `none`: calls Topics saw but cannot name; `unseen`: points with no call in their hour. */
export type QuotaUseRowKind = "item" | "none" | "unseen";
/**
 * What an open row is made of. Projects: `hand` (a person opened it) and `auto`.
 * Accounts: the `current` week and what was used `before` its last reset.
 * Models: projects. People: requests. `rest` closes every list, with its `count`.
 */
export type QuotaUsePartKind = "hand" | "auto" | "current" | "before" | "project" | "request" | "none" | "rest";

export interface QuotaUsePart {
  kind: QuotaUsePartKind;
  key: string | null;
  /** A project's folder name or a request's text; empty where the kind says it all. */
  name: string;
  points: number;
  /** How many the `rest` stands for. */
  count: number;
}

export interface QuotaUseChat { topicId: string; title: string; points: number }

export interface QuotaUseRow {
  kind: QuotaUseRowKind;
  /** Project id, account label, model id or person id; null when `kind` is not `item`. */
  key: string | null;
  name: string;
  points: number;
  /** They add up to `points`. */
  parts: QuotaUsePart[];
  lastAtMs: number | null;
  /** Model calls; null for an account, whose calls nobody records. */
  calls: number | null;
  /** The heaviest chats of a project, most first. */
  chats: QuotaUseChat[];
}

/** One day against the same day of the weeks before. Today is compared up to this hour. */
export interface QuotaUseDay {
  dayMs: number;
  used: number;
  /** Mean of the weeks that were read; null when none was. */
  usual: number | null;
  weeks: number;
}

/** How fast the week goes, from the last 24 hours. The page turns it into «ends today at…». */
export interface QuotaUsePace {
  pointsPerHour: number;
  /** Hours of the last 24 with a reading. */
  hoursRead: number;
  lastReadMs: number | null;
  /** False with few or old readings: the page must say so and promise nothing. */
  reliable: boolean;
}

export interface QuotaUse {
  days: QuotaUseDays;
  sinceMs: number;
  /** When this was counted. */
  at: number;
  /** False: no quota history on this machine, nothing below is a number to show. */
  read: boolean;
  /** First reading ever, ms: a window that starts before it is cut. */
  readFromMs: number | null;
  /** Days of the window still to be counted (the first run after an install): `total` and the views leave them out. */
  pendingDays: number;
  total: number;
  views: Record<QuotaUseView, QuotaUseRow[]>;
  /** The last seven days, oldest first, whatever `days` is. */
  week: QuotaUseDay[];
  pace: QuotaUsePace;
}

/** Hours read in the last 24, and age of the last reading, under which nothing is promised. */
export const PACE_MIN_HOURS = 12;
export const PACE_MAX_AGE_MS = 60 * 60_000;
/** Weeks every day needs behind it before «faster than usual» is said. */
export const USUAL_MIN_WEEKS = 2;

export function parseQuotaUseDays(raw: string | null): QuotaUseDays {
  const n = Number(raw);
  return (QUOTA_USE_DAYS as readonly number[]).includes(n) ? (n as QuotaUseDays) : 7;
}

/**
 * `values` as whole units that add up to `total` rounded: each is floored and
 * the missing units go to the largest remainders, the first one on a tie.
 * The server counts in thousandths, the page shows whole percents.
 */
export function wholeShares(values: readonly number[], total: number): number[] {
  const out = values.map((v) => Math.floor(v));
  const order = values.map((v, i) => ({ i, rest: v - Math.floor(v) })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  let missing = Math.round(total) - out.reduce((s, v) => s + v, 0);
  for (let k = 0; missing > 0 && order.length > 0; k = (k + 1) % order.length, missing--) out[order[k]!.i]! += 1;
  return out;
}

/** The last seven days against the usual ones: 1.24 is 24% more. Null when a day has too few weeks behind it. */
export function againstUsual(week: readonly QuotaUseDay[]): number | null {
  if (week.length === 0 || week.some((d) => d.usual === null || d.weeks < USUAL_MIN_WEEKS)) return null;
  const usual = week.reduce((s, d) => s + d.usual!, 0);
  return usual > 0 ? week.reduce((s, d) => s + d.used, 0) / usual : null;
}
