/**
 * First values that both sides need: the server applies them when nobody chose,
 * the Settings page says them as «the value of before».
 */

/** Minutes a background command may run before it is stopped. */
export const DEFAULT_COMMAND_MAX_MINUTES = 10;

/** Ceilings of the helpers, in percent of one account's week. */
export const DEFAULT_SUBAGENT_CAPS_PCT = { child: 4, chain: 10, parent: 12 } as const;

/** The project limit that is proposed, in percent of the week. */
export const DEFAULT_PROJECT_LIMIT_PCT = 10;

/** A cheap model lays out unknown tool results. */
export const DEFAULT_READABLE_VIEW_ON = true;

/** The standing cleanup of the attachments folder. */
export const DEFAULT_MEDIA_CLEANUP = { enabled: false, proofDays: 3, videoDays: 1 } as const;
export const MEDIA_CLEANUP_DAYS_RANGE = { min: 1, max: 3650 } as const;
