/**
 * WHAT A PROJECT HAS SPENT of the weekly Claude quota (project quota).
 *
 * Born from a measured miss: on 2026-11-17 an account rose from 0 to 90% of
 * the week in nine hours and nobody noticed, because `project-usage.ts` (the
 * dashboard's dollar view) never looks at the native engine's share of the real
 * spend, nor at Claude Code transcripts running outside Topics entirely. This
 * module answers a narrower, truer question: not "how many tokens", but "how
 * many points of the weekly quota", the unit `person-usage.ts` already reports
 * per PERSON, reusing its `pointsPerHour` and `splitPoints` rather than writing
 * a second copy.
 *
 * Which calls there are, what each weighs and which project each belongs to is
 * `project-calls.ts`. Here the hour's points are split across them and summed
 * per project, per surface (card, chat, their subagents, outside Topics,
 * one-shot calls) and per chat. Every call lands in exactly one project row or
 * in the "outside projects" row (`projectId: null`), so the rows add up to the
 * quota the account really lost.
 */
import type { Database } from "bun:sqlite";
import { QUOTA_SURFACES, USAGE_FAMILIES, type UsageFamily, type ProjectQuotaResult, type ProjectQuotaRow, type QuotaChatRow, type QuotaPoints, type QuotaSurface } from "../../shared/usage-shapes";
import { HOUR_MS, pointsPerHour, readHistory, splitPoints, usageHistoryFile } from "./person-usage";
import { messageQuotaPct, messageSpend, quotaHours, quotaRates, spendOf, type QuotaRates } from "./message-quota";
import { collectProjectCalls, type TranscriptFile } from "./project-calls";
import { buildFolderResolver } from "./project-folders";
import { limitContext, noteAgentHomeProject, readProjectLimitSetting } from "./project-limit";

export interface ProjectQuotaOptions {
  now?: number;
  historyFile?: string;
  listTranscripts?: () => TranscriptFile[];
  /** Where the worktree manager keeps worktrees; the server's own root by default. */
  worktreesRoot?: string;
}

/** The table, plus the hourly factors a single message is priced with. The factors stay on the server. */
export interface ProjectQuotaReading extends ProjectQuotaResult { rates?: QuotaRates | null }

const TOP_CHATS = 5;

interface Bucket { w24: number; w7: number; p24: number; p7: number }
const emptyBucket = (): Bucket => ({ w24: 0, w7: 0, p24: 0, p7: 0 });

function add(b: Bucket, weight: number, points: number, in24h: boolean): void {
  b.w7 += weight; b.p7 += points;
  if (in24h) { b.w24 += weight; b.p24 += points; }
}

interface ProjectTotals extends Bucket {
  projectPath: string | null;
  surfaces: Map<QuotaSurface, Bucket>;
  families: Map<UsageFamily, Bucket>;
  chats: Map<string, Bucket & { surface: "card" | "chat" }>;
}

/** Points in the last 24h and last 7d, per project, from the quota history's hourly rise split by call weight. */
export function projectQuota(db: Database, o: ProjectQuotaOptions = {}): ProjectQuotaReading {
  const untilMs = o.now ?? Date.now();
  const sinceMs = untilMs - 7 * 24 * HOUR_MS;
  const since24hMs = untilMs - 24 * HOUR_MS;
  const folders = buildFolderResolver(db, o.worktreesRoot);
  const calls = collectProjectCalls(db, folders, { sinceMs, untilMs, listTranscripts: o.listTranscripts });
  const history = readHistory(o.historyFile ?? usageHistoryFile());
  const quotaHistory = !!history;
  const hourPoints = history ? pointsPerHour(history, sinceMs, untilMs) : null;
  if (hourPoints) splitPoints(calls, hourPoints);
  const rates = history && hourPoints ? quotaRates([...messageSpend(db, sinceMs, untilMs), ...calls.filter((c) => !c.onMessage)], hourPoints, quotaHours(history), sinceMs, untilMs) : null;

  const OUTSIDE = "\u0000outside";
  const byProject = new Map<string, ProjectTotals>();
  const totalsOf = (key: string, path: string | null): ProjectTotals => {
    let e = byProject.get(key);
    if (!e) byProject.set(key, (e = { ...emptyBucket(), projectPath: path, surfaces: new Map(), families: new Map(), chats: new Map() }));
    return e;
  };
  // Registered projects with no calls still get their row: the meter needs their limit.
  for (const p of folders.projects) totalsOf(p.id, p.path);

  const chatNames = new Map((db.query("SELECT id, name FROM topics").all() as Array<{ id: string; name: string }>).map((t) => [t.id, t.name]));
  const chatModels = new Map((db.query("SELECT id, model FROM topics").all() as Array<{ id: string; model: string | null }>).map((t) => [t.id, t.model]));
  for (const c of calls) {
    const e = c.projectId ? totalsOf(c.projectId, c.projectPath) : totalsOf(OUTSIDE, null);
    e.projectPath ??= c.projectPath;
    const points = c.points ?? 0;
    const in24h = c.ts > since24hMs;
    add(e, c.weight, points, in24h);
    let s = e.surfaces.get(c.surface);
    if (!s) e.surfaces.set(c.surface, (s = emptyBucket()));
    add(s, c.weight, points, in24h);
    let f = e.families.get(c.family);
    if (!f) e.families.set(c.family, (f = emptyBucket()));
    add(f, c.weight, points, in24h);
    if (c.chatId && c.projectId) {
      let ch = e.chats.get(c.chatId);
      if (!ch) e.chats.set(c.chatId, (ch = { ...emptyBucket(), surface: c.surface === "card" || c.surface === "cardSubagent" ? "card" : "chat" }));
      add(ch, c.weight, points, in24h);
    }
  }

  const pointsOf = (b: Bucket): QuotaPoints => ({ points24h: quotaHistory ? round1(b.p24) : null, points7d: quotaHistory ? round1(b.p7) : null });
  const rows: ProjectQuotaRow[] = [...byProject].map(([key, e]) => {
    const projectId = key === OUTSIDE ? null : key;
    const topChats: QuotaChatRow[] = [...e.chats].map(([chatId, b]) => ({ topicId: chatId, title: chatNames.get(chatId) ?? chatId, surface: b.surface, model: chatModels.get(chatId) ?? null, ...pointsOf(b), _rank: quotaHistory ? [b.p24, b.p7] : [b.w24, b.w7] }))
      .sort((a, b) => b._rank[0]! - a._rank[0]! || b._rank[1]! - a._rank[1]!)
      .slice(0, TOP_CHATS).map(({ _rank, ...row }) => row);
    return {
      projectId, projectPath: e.projectPath, ...pointsOf(e),
      weighted24h: Math.round(e.w24), weighted7d: Math.round(e.w7),
      limit: null, limitUnit: "pct" as const, limitValue: null, measured24h: null,
      brakeCents24h: Math.round(Math.max(0, e.w24 - (e.surfaces.get("outside")?.w24 ?? 0)) / 10_000),
      brakePoints24h: quotaHistory ? round1(Math.max(0, e.p24 - (e.surfaces.get("outside")?.p24 ?? 0))) : null,
      surfaces: Object.fromEntries(QUOTA_SURFACES.map((s) => [s, pointsOf(e.surfaces.get(s) ?? emptyBucket())])) as Record<QuotaSurface, QuotaPoints>,
      families: Object.fromEntries(USAGE_FAMILIES.map((f) => [f, pointsOf(e.families.get(f) ?? emptyBucket())])) as Record<UsageFamily, QuotaPoints>,
      topChats,
    };
  }).sort((a, b) => (b.points7d ?? b.weighted7d) - (a.points7d ?? a.weighted7d));

  // Every chat's points, not only each project's top ones: the consumption tree reads one per row.
  const split = [...byProject.values()].flatMap((e) => [...e.chats].map(([chatId, b]) => [chatId, round1(b.p24)] as const));
  const chatPoints24h = quotaHistory ? Object.fromEntries([...new Map<string, number | null>([...split, ...messageShares(db, rates, since24hMs, untilMs)])].filter((e): e is [string, number] => e[1] !== null)) : {};
  return withLimits(db, { quotaHistory, projects: rows, rates, chatPoints24h });
}

/**
 * The share of each chat that has messages of its own, summed exactly as the
 * chat shows them, one by one: the same chat never reads two figures. A chat
 * whose messages cannot be priced gets `null`, which drops the split figure.
 */
function messageShares(db: Database, rates: QuotaRates | null, sinceMs: number, untilMs: number): Map<string, number | null> {
  const rows = db.query(
    `SELECT t.id topicId, t.provider provider, m.timestamp timestamp, m.model model, m.usage_prompt_tokens usagePromptTokens, m.usage_completion_tokens usageCompletionTokens,
        m.cache_read_tokens cacheReadTokens, m.cache_creation_tokens cacheCreationTokens, m.cache_creation_1h_tokens cacheCreation1hTokens
     FROM messages m JOIN topics t ON t.session_key = m.session_key
     WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ? AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0)`,
  ).all(new Date(sinceMs).toISOString(), new Date(untilMs).toISOString()) as Array<Parameters<typeof spendOf>[0] & { topicId: string; provider: string | null }>;
  const shares = new Map<string, number | null>();
  for (const m of rows) {
    const pct = messageQuotaPct(m, rates, m.provider);
    const sum = shares.get(m.topicId) ?? null;
    shares.set(m.topicId, pct === null ? sum : (sum ?? 0) + Math.round(pct * 10_000) / 10_000);
  }
  return shares;
}

/**
 * Each row's current limit. Apart from the count so a caller that reuses a
 * minute-old count (the route) still shows a limit changed a second ago.
 */
export function withLimits<T extends ProjectQuotaResult>(db: Database, result: T): T {
  limitContext(db); // one read of the context (defaults, agent-home exemptions) for the whole table
  return {
    ...result,
    projects: result.projects.map((p) => {
      if (p.projectId === null) return p;
      noteAgentHomeProject(p.projectId, p.projectPath);
      const s = readProjectLimitSetting(db, p.projectId);
      return { ...p, limit: s.limit, limitUnit: s.unit, limitValue: s.value, measured24h: s.unit === "currency" ? p.brakeCents24h : p.brakePoints24h };
    }),
  };
}

/**
 * How long one reading is good for readers that only display it: the meter
 * stays within five minutes of the truth, on windows of 24 h and 7 d.
 * Was one minute: a run walks ~13k transcripts and scans a week of messages,
 * and at one per minute it was ~16% of a core on an idle server (profiled
 * 2026-12-04).
 */
export const PROJECT_QUOTA_TTL_MS = 5 * 60_000;

interface Reading { at: number; data: ProjectQuotaReading }
interface ReadingSlot { reading: Reading | null; stale: boolean; pending: Promise<Reading | null> | null }

const slots = new WeakMap<Database, ReadingSlot>();

/** Computes a fresh `projectQuota` somewhere other than the caller's thread. */
export type ProjectQuotaRunner = (db: Database, now: number) => Promise<ProjectQuotaReading>;

const QUOTA_WORKER_TIMEOUT_MS = 120_000;

/** Where the worker module lives: next to this file, or at the compiled binary's root. */
export function quotaWorkerSpec(moduleUrl: string = import.meta.url, main: string = typeof Bun !== "undefined" ? Bun.main : ""): string {
  if (/\$bunfs|~BUN|%7EBUN/i.test(moduleUrl) || /\$bunfs|~BUN/i.test(main)) return "./usage/project-quota-worker.ts";
  return new URL("./project-quota-worker.ts", moduleUrl).href;
}

/** One short-lived Worker per run: its memory goes back as soon as the answer is in. */
const workerRunner: ProjectQuotaRunner = (db, now) => {
  const dbPath = db.filename;
  // An in-memory database cannot be opened by another thread: only tests have one.
  if (!dbPath || dbPath === ":memory:") return Promise.resolve().then(() => projectQuota(db, { now }));
  return new Promise<ProjectQuotaReading>((resolve, reject) => {
    const worker = new Worker(quotaWorkerSpec());
    const done = (fn: () => void) => { clearTimeout(timer); worker.terminate(); fn(); };
    const timer = setTimeout(() => done(() => reject(new Error("project quota worker timed out"))), QUOTA_WORKER_TIMEOUT_MS);
    (worker as unknown as { unref?: () => void }).unref?.();
    worker.onmessage = (e: MessageEvent<{ data?: ProjectQuotaReading; error?: string }>) => {
      const m = e.data;
      done(() => (m.data ? resolve(m.data) : reject(new Error(m.error ?? "project quota worker failed"))));
    };
    worker.onerror = (err) => done(() => reject(new Error((err as ErrorEvent).message ?? "project quota worker crashed")));
    worker.postMessage({ id: 1, dbPath, now });
  });
};

let runner: ProjectQuotaRunner = workerRunner;

/** @internal Test seam: swaps the thing that computes a reading; call with no argument to restore. */
export function setProjectQuotaRunnerForTests(r?: ProjectQuotaRunner): void { runner = r ?? workerRunner; }

function slotOf(db: Database): ReadingSlot {
  let s = slots.get(db);
  if (!s) { s = { reading: null, stale: false, pending: null }; slots.set(db, s); }
  return s;
}

/** Starts (or joins) the recomputation of `db`'s reading; never throws, resolves null when it failed. */
export function refreshProjectQuota(db: Database, now: number = Date.now()): Promise<Reading | null> {
  const slot = slotOf(db);
  if (slot.pending) return slot.pending;
  slot.pending = runner(db, now).then(
    (raw): Reading | null => {
      // Limits are the main thread's to apply: its settings and agent-home knowledge are the live ones.
      const reading = { at: now, data: withLimits(db, raw) };
      slot.reading = reading;
      slot.stale = false;
      return reading;
    },
  // A `.catch` after the `.then`, not the second argument of it: `withLimits` runs inside the success
  // branch and throws when the database was closed mid-read, which a sibling rejection handler never sees.
  ).catch((err: unknown) => { console.warn("[project-quota] recompute failed:", (err as Error).message); return null; }).finally(() => { slot.pending = null; });
  return slot.pending;
}

/**
 * `projectQuota` for readers that display it: the last reading, now, without
 * ever computing on the caller's thread.
 *
 * One run walks every transcript and scans the call tables (about 1.7 s). Run
 * on the event loop it was the top cause of `[LAG] loop stopped`, and the pause
 * route once recomputed it on every socket reconnect (2026-12-02: 203 runs in
 * an hour). Now a reading older than the TTL (or marked stale) is still served
 * at once while a Worker recomputes behind it. Before the first reading
 * exists the answer is `null`: callers show nothing, or wait for
 * `refreshProjectQuota`.
 */
export function sharedProjectQuota(db: Database, now: number = Date.now()): Reading | null {
  const slot = slotOf(db);
  const hit = slot.reading;
  const fresh = !!hit && !slot.stale && now >= hit.at && now - hit.at < PROJECT_QUOTA_TTL_MS;
  if (!fresh) void refreshProjectQuota(db, now);
  return hit;
}

/**
 * Points of an account's week per dollar of list price, from the last reading;
 * `null` without a rise in the last 7 days. It waits for the first reading: the
 * client asks again only after five minutes, so a `null` given at boot kept a
 * new device on tokens for that long.
 */
export async function quotaPointsPerUsd(db: Database): Promise<number | null> {
  return (await sharedProjectQuotaAsync(db))?.data.rates?.pointsPerUsd ?? null;
}

/** The same rate from the last reading, for a sentence written now: it never waits, so `null` until the first reading. */
export function lastPointsPerUsd(db: Database): number | null {
  return sharedProjectQuota(db)?.data.rates?.pointsPerUsd ?? null;
}

/**
 * `{ quotaPct }` to spread on a message or on a frame, empty when it cannot be
 * told. From the last reading, without starting one: every history page and
 * every usage frame asks, and the pause sweep already keeps the reading warm.
 */
export function messageQuotaField(db: Database, m: Parameters<typeof messageQuotaPct>[0], provider: string | null | undefined): { quotaPct?: number } {
  const pct = messageQuotaPct(m, slots.get(db)?.reading?.data.rates, provider);
  return pct === null ? {} : { quotaPct: Math.round(pct * 10_000) / 10_000 };
}

/**
 * A reading started after this call, for a click that must see what just
 * changed (a limit set below the spend must open the pause at once). A run
 * already in flight may predate the change, so it is waited out and a new one
 * started. Computed in the Worker: the click waits, the loop does not.
 */
export async function freshProjectQuota(db: Database, now: number = Date.now()): Promise<Reading | null> {
  const inFlight = slotOf(db).pending;
  if (inFlight) await inFlight;
  return refreshProjectQuota(db, now);
}

/** The shared reading, waiting for the first one if there is none yet. */
export async function sharedProjectQuotaAsync(db: Database, now: number = Date.now()): Promise<Reading | null> {
  return sharedProjectQuota(db, now) ?? refreshProjectQuota(db, now);
}

/** After a project changed measure unit its cached number is in the old one: re-apply the limits now, recompute behind. */
export function forgetSharedProjectQuota(db: Database): void {
  const slot = slots.get(db);
  if (!slot?.reading) return;
  slot.reading = { at: slot.reading.at, data: withLimits(db, slot.reading.data) };
  slot.stale = true;
}

function round1(x: number): number { return Math.round(x * 10) / 10; }
