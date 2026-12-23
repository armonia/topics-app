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

/**
 * Reads a `{ "address": "thread" }` dict constant (e.g. `PEC_THREADS`) out of the legacy watcher's Python source,
 * so the PEC map converts without dumping it by hand. Only string keys and string or integer values are read;
 * anything else in the literal throws, naming the constant: a silently dropped address would lose its mail.
 */
export function pythonDictConstant(source: string, name: string): Record<string, string> {
  const start = new RegExp(`^${name}\\s*(?::[^=\\n]*)?=\\s*\\{`, "m").exec(source);
  if (!start) throw new Error(`${name}: not found`);
  const body = dictBody(source, start.index + start[0].length, name);
  const entry = /\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\d+)\s*(?:,|$)/y;
  const out: Record<string, string> = {};
  let at = 0;
  while (at < body.length && body.slice(at).trim()) {
    entry.lastIndex = at;
    const m = entry.exec(body);
    if (!m) throw new Error(`${name}: cannot read near "${body.slice(at).trim().slice(0, 40)}"`);
    const unquote = (t: string) => (/^\d+$/.test(t) ? t : t.slice(1, -1));
    out[unquote(m[1]!)] = unquote(m[2]!);
    at = entry.lastIndex;
  }
  return out;
}

/**
 * The text of a dict literal from just after its `{` to its matching `}`, with `#` comments removed.
 * Braces and `#` inside quoted strings or comments are text, not syntax: a `}` in a comment must not end the dict
 * early, or every entry after it would be dropped silently.
 */
function dictBody(source: string, open: number, name: string): string {
  let out = "";
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== ch && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
      if (source[j] !== ch) throw new Error(`${name}: unterminated string`);
      out += source.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}" && depth-- === 0) return out;
    out += ch;
  }
  throw new Error(`${name}: unterminated dict`);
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
