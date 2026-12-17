/**
 * The table of client jobs (sender, subject, channel, active flag) as mail rules: one `chat` rule per entry.
 * A pure converter: the owner runs it once on the table they keep and saves the result through the rules route.
 * The active flag becomes the rule's switch; the sender must be verified like any rule on `from`.
 */
export interface ClientJob {
  /** Addresses or domains the job's mail comes from. */
  senders: string[];
  /** Words the subject must contain, when the job is told apart by it. */
  subject?: string;
  /** The Discord thread (or chat key) the job lives in. */
  thread: string;
  active: boolean;
  /** The owner's instruction for the chat that wakes up. */
  brief?: string;
}

export interface ClientJobRule {
  name: string;
  condition: { from: string; subjectContains?: string };
  actions: Array<{ kind: "chat"; topic: string; brief?: string }>;
  stop: boolean;
  enabled: boolean;
}

/** The legacy watcher's spellings for the same fields (data keys, read as strings). */
const LEGACY_KEYS = {
  senders: ["senders", "mittenti", "mittente", "from"],
  subject: ["subject", "oggetto"],
  thread: ["thread", "canale", "thread_id", "channel"],
  active: ["active", "sviluppo_attivo", "attivo"],
  brief: ["brief", "istruzioni"],
} as const;

function pick(entry: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) if (entry[key] !== undefined && entry[key] !== null) return entry[key];
  return undefined;
}

function toJob(entry: unknown, where: string): ClientJob {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${where}: not an object`);
  const row = entry as Record<string, unknown>;
  const rawSenders = pick(row, LEGACY_KEYS.senders);
  const senders = (Array.isArray(rawSenders) ? rawSenders : [rawSenders])
    .filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean);
  const rawThread = pick(row, LEGACY_KEYS.thread);
  const thread = typeof rawThread === "number" ? String(rawThread) : typeof rawThread === "string" ? rawThread.trim() : "";
  if (senders.length === 0) throw new Error(`${where}: no sender`);
  if (!thread) throw new Error(`${where}: no thread`);
  const subject = pick(row, LEGACY_KEYS.subject);
  const brief = pick(row, LEGACY_KEYS.brief);
  const active = pick(row, LEGACY_KEYS.active);
  return {
    senders,
    thread,
    // A table entry with no flag was being forwarded by the legacy watcher: keep it on.
    active: active === undefined ? true : active === true || active === "true" || active === 1,
    ...(typeof subject === "string" && subject.trim() ? { subject: subject.trim() } : {}),
    ...(typeof brief === "string" && brief.trim() ? { brief: brief.trim() } : {}),
  };
}

/**
 * Reads the legacy watcher's tables as `ClientJob`s, so the owner converts them as they are:
 * - the client jobs table: an array of entries, or an object of entries keyed by client name;
 * - the PEC map (`PEC_THREADS` dumped as JSON): `{ "address": "thread" }`, every entry active.
 * Throws on an entry it cannot read, naming it: a silently dropped client would lose its mail.
 */
export function legacyTableToJobs(raw: unknown): ClientJob[] {
  if (Array.isArray(raw)) return raw.map((entry, i) => toJob(entry, `entry ${i}`));
  if (!raw || typeof raw !== "object") throw new Error("table: expected an array or an object");
  return Object.entries(raw as Record<string, unknown>).map(([key, value]) =>
    typeof value === "string" || typeof value === "number"
      ? toJob({ senders: [key], thread: value }, `"${key}"`)
      : toJob(value, `"${key}"`));
}

export function clientJobsToRules(jobs: ClientJob[], label = "Client job"): ClientJobRule[] {
  return jobs.flatMap((job) => job.senders.map((from): ClientJobRule => ({
    name: `${label}: ${from}${job.subject ? ` / ${job.subject}` : ""}`.slice(0, 80),
    condition: { from, ...(job.subject ? { subjectContains: job.subject } : {}) },
    actions: [{ kind: "chat", topic: job.thread, ...(job.brief ? { brief: job.brief } : {}) }],
    stop: false,
    enabled: job.active,
  })));
}
