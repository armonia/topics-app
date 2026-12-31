// Every vdm account the cloud may launch on, in priority order (higher = preferred).
// A new session goes to the highest-priority account that has quota (5-hour and 7-day windows
// under the threshold), is linked to GitHub and did not just refuse. A refusal or an exhausted
// window moves to the next one; there is no cap of seats.

/** At or above this utilization a window counts as spent. */
export const ACCOUNT_QUOTA_THRESHOLD = 95;

