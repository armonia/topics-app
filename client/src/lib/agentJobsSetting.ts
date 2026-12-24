/**
 * The `agentJobs` choice inside `scheduledDelivery`, one JSON text that also
 * holds the adapter, the owner destination, the quiet hours and the digest. The
 * switch owns that one key: everything else goes back exactly as it was read.
 */
function parseDelivery(raw: string | null): Record<string, unknown> {
  try {
    const value: unknown = raw ? JSON.parse(raw) : {};
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {}; // unreadable = nothing set, the same reading as the server's
  }
}

/** True when the jobs agents create start on their own; anything but `auto` waits for the person. */
export const agentJobsStartAlone = (raw: string | null): boolean => parseDelivery(raw).agentJobs === 'auto';

export const withAgentJobs = (raw: string | null, startAlone: boolean): string =>
  JSON.stringify({ ...parseDelivery(raw), agentJobs: startAlone ? 'auto' : 'ask' });
