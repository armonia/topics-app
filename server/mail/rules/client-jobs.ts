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

export function clientJobsToRules(jobs: ClientJob[], label = "Client job"): ClientJobRule[] {
  return jobs.flatMap((job) => job.senders.map((from): ClientJobRule => ({
    name: `${label}: ${from}${job.subject ? ` / ${job.subject}` : ""}`.slice(0, 80),
    condition: { from, ...(job.subject ? { subjectContains: job.subject } : {}) },
    actions: [{ kind: "chat", topic: job.thread, ...(job.brief ? { brief: job.brief } : {}) }],
    stop: false,
    enabled: job.active,
  })));
}
