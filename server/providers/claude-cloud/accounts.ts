// Every vdm account the cloud may launch on, in priority order (higher = preferred).
// A new session goes to the highest-priority account that has quota (5-hour and 7-day windows
// under the threshold), is linked to GitHub and did not just refuse. A refusal or an exhausted
// window moves to the next one; there is no cap of seats.

import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { subscriptionFrom } from "../claude/subscription";

export const SWITCHER_ACCOUNTS_DIR = () => join(homedir(), ".claude/account-switcher/accounts");

/** The sessions API needs both scopes (an inference-only token gets 403). */
const SESSION_SCOPES = ["user:profile", "user:sessions:claude_code"];

export interface SwitcherAccount { name: string; label: string | null; priority: number; billing?: boolean; tier?: string | null }

const unreadableBilling = new Set<string>();

/**
 * `<name>.billing` is written by the account switcher's proxy when Anthropic refuses the account for
 * payment (overdue or cancelled subscription) and removed when it answers again: while it holds a
 * record the account takes no session. No file, or one that does not parse, is a normal account.
 */
function paymentBlocked(dir: string, name: string): boolean {
  let why: string;
  try {
    const record: unknown = JSON.parse(readFileSync(join(dir, `${name}.billing`), "utf8"));
    if (record && typeof record === "object" && !Array.isArray(record)) return true;
    why = "not a record";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    why = err instanceof Error ? err.message : String(err);
  }
  if (!unreadableBilling.has(name)) {
    unreadableBilling.add(name);
    console.warn(`[claude-cloud] ${name}.billing is unreadable, the account is treated as paid: ${why}`);
  }
  return false;
}

/** vdm accounts whose login can open cloud sessions, priority first (missing priority = 0), then name. */
export function listSwitcherCloudAccounts(dir: string = SWITCHER_ACCOUNTS_DIR()): SwitcherAccount[] {
  let names: string[] = [];
  try { names = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)); } catch { return []; }
  const read = (f: string) => { try { return readFileSync(join(dir, f), "utf8").trim(); } catch { return null; } };
  const out: SwitcherAccount[] = [];
  for (const name of names) {
    let scopes: string[] = [];
    let tier: string | null = null;
    try {
      const j = JSON.parse(read(`${name}.json`) ?? "{}");
      scopes = j.claudeAiOauth?.scopes ?? j.scopes ?? [];
      tier = subscriptionFrom(j.claudeAiOauth ?? j)?.tier ?? null;
    } catch { continue; }
    if (!SESSION_SCOPES.every((s) => scopes.includes(s))) continue;
    const p = Number(read(`${name}.priority`));
    out.push({ name, label: read(`${name}.label`), priority: Number.isFinite(p) ? p : 0, billing: paymentBlocked(dir, name), tier });
  }
  return out.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
}

/** Utilization of the two windows, 0..100; null = unreadable (never excludes the account). */
export interface AccountQuota { fiveHour: number | null; sevenDay: number | null; resetsAtMs?: number | null; weekResetsAtMs?: number | null }

/** At or above this utilization a window counts as spent. */
export const ACCOUNT_QUOTA_THRESHOLD = 95;

export type CloudAccountBlock = "quota" | "github" | "refused";

export interface CloudAccountRow {
  account: string;
  label: string | null;
  priority: number;
  /** The plan tier of its login (`rateLimitTier`), which sizes its week in the pace. */
  tier?: string | null;
  liveSessions: number;
  fiveHour: number | null;
  sevenDay: number | null;
  weekResetsAtMs: number | null;
  /** `ok`, or why it is skipped now. */
  state: "ok" | CloudAccountBlock | "billing";
  reason: string | null;
  until: number | null;
}

/** How long an account stays skipped after a refusal with no published end. */
export const ACCOUNT_BLOCK_MS: Readonly<Record<CloudAccountBlock, number>> = { quota: 30 * 60_000, github: 6 * 3_600_000, refused: 30 * 60_000 };

export interface CloudAccountRotation {
  /** Read every account's quota again if the kept reading is old, before a launch chooses. */
  refresh(): Promise<void>;
  /** Accounts a new session may try, best first. */
  order(): string[];
  /** The account refused or ran out: skip it until `untilMs` (default by kind). */
  block(account: string, kind: CloudAccountBlock, why: string, untilMs?: number | null): void;
  /** One line per account for the cloud row. */
  rows(liveOf: (account: string) => number): CloudAccountRow[];
}

/** The plan each account is on according to the account engine; null = it says nothing about it. */
export interface PlanReader {
  (account: string): string | null;
  refresh(): Promise<void>;
}

/** One read of every account's plan at a time, kept as the quota is. */
export function cachedPlanReader(read: () => Promise<Map<string, string> | null>, opts: { ttlMs?: number; now?: () => number } = {}): PlanReader {
  const all = cachedReader(read, opts);
  return Object.assign((account: string) => all("")?.get(account) ?? null, { refresh: () => all.refresh("") });
}

export function createCloudAccountRotation(deps: {
  accounts: () => SwitcherAccount[];
  /** The engine's word on each plan (`/api/profiles`), before the saved login's. */
  planOf?: PlanReader;
  /** Last known quota of an account (cached reader); null = unknown. */
  quotaOf?: (account: string) => AccountQuota | null;
  /** Fallback while `quotaOf` has no answer yet (the first round): the sampler's last reading. */
  readingOf?: (account: SwitcherAccount) => AccountQuota | null;
  now?: () => number;
  /** Waits for a current `quotaOf` of one account. */
  refreshQuota?: (account: string) => Promise<void>;
  /** An account was just skipped: whoever keeps a view of the order reads it again. */
  onBlock?: () => void;
}): CloudAccountRotation {
  const now = deps.now ?? Date.now;
  const blocks = new Map<string, { kind: CloudAccountBlock; why: string; until: number }>();
  const activeBlock = (a: string) => {
    const b = blocks.get(a);
    if (b && b.until <= now()) { blocks.delete(a); return null; }
    return b ?? null;
  };
  const spent = (q: AccountQuota | null | undefined) =>
    !!q && ((q.fiveHour ?? 0) >= ACCOUNT_QUOTA_THRESHOLD || (q.sevenDay ?? 0) >= ACCOUNT_QUOTA_THRESHOLD);
  const quotaFor = (a: SwitcherAccount): AccountQuota | null => deps.quotaOf?.(a.name) ?? deps.readingOf?.(a) ?? null;
  /** The last weekly renewal each account reported: a read answering 429 must not forget it. */
  const renewals = new Map<string, number>();
  const renewalOf = (a: SwitcherAccount): number | null => {
    const read = quotaFor(a)?.weekResetsAtMs;
    if (read) renewals.set(a.name, read);
    const kept = renewals.get(a.name);
    return kept !== undefined && kept > now() ? kept : null;
  };
  const stateOf = (a: SwitcherAccount): { state: CloudAccountRow["state"]; reason: string | null; until: number | null } => {
    if (a.billing) return { state: "billing", reason: "subscription unpaid or cancelled", until: null };
    const b = activeBlock(a.name);
    if (b) return { state: b.kind, reason: b.why, until: b.until };
    const q = quotaFor(a);
    if (spent(q)) return { state: "quota", reason: `quota at ${Math.max(q!.fiveHour ?? 0, q!.sevenDay ?? 0)}%`, until: q!.resetsAtMs ?? null };
    return { state: "ok", reason: null, until: null };
  };
  return {
    refresh: async () => { await Promise.all([deps.planOf?.refresh(), ...deps.accounts().map((a) => deps.refreshQuota?.(a.name))]); },
    // An account with a known quota under the threshold goes before one nobody has measured yet.
    order: () => {
      const ok = deps.accounts().filter((a) => stateOf(a).state === "ok");
      const known = (a: SwitcherAccount) => { const q = quotaFor(a); return !!q && (q.fiveHour != null || q.sevenDay != null); };
      return [...ok.filter(known), ...ok.filter((a) => !known(a))].map((a) => a.name);
    },
    block(account, kind, why, untilMs) {
      blocks.set(account, { kind, why: why.slice(0, 160), until: untilMs && untilMs > now() ? untilMs : now() + ACCOUNT_BLOCK_MS[kind] });
      deps.onBlock?.();
    },
    rows: (liveOf) => deps.accounts().map((a) => {
      const q = quotaFor(a);
      return { account: a.name, label: a.label, priority: a.priority, tier: deps.planOf?.(a.name) ?? a.tier ?? null, liveSessions: liveOf(a.name), fiveHour: q?.fiveHour ?? null, sevenDay: q?.sevenDay ?? null, weekResetsAtMs: renewalOf(a), ...stateOf(a) };
    }),
  };
}

/** How long a launch waits for a quota read before going on with the last one. */
const REFRESH_WAIT_MS = 5_000;

export interface CachedReader<T> {
  (account: string): T | null;
  /** Resolves once the kept value is at most `ttlMs` old (or after a few seconds of silence). */
  refresh(account: string): Promise<void>;
}

/** A synchronous reader over an async source: answers the last value, refreshes in the background every `ttlMs`. */
function cachedReader<T>(read: (account: string) => Promise<T | null>, opts: { ttlMs?: number; now?: () => number } = {}): CachedReader<T> {
  const ttl = opts.ttlMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { at: number; q: T | null; asking: Promise<void> | null }>();
  const look = (account: string) => {
    const hit = cache.get(account) ?? { at: -Infinity, q: null, asking: null };
    if (!hit.asking && now() - hit.at >= ttl) {
      cache.set(account, hit);
      hit.asking = read(account).then((q) => { hit.q = q; }, () => {}).finally(() => { hit.at = now(); hit.asking = null; });
    }
    return hit;
  };
  return Object.assign((account: string) => look(account).q, {
    refresh: async (account: string) => {
      const { asking } = look(account);
      if (!asking) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([asking, new Promise<void>((done) => { timer = setTimeout(done, REFRESH_WAIT_MS); })]);
      clearTimeout(timer);
    },
  });
}

export type QuotaReader = CachedReader<AccountQuota>;

export function cachedQuotaReader(read: (account: string) => Promise<AccountQuota | null>, opts: { ttlMs?: number; now?: () => number } = {}): QuotaReader {
  return cachedReader(read, opts);
}
