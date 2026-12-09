/**
 * THE USAGE HUB'S PROJECT BUDGETS, seen from Topics.
 *
 * The hub keeps one weekly budget per project (`budgetPct`, share of the
 * Claude week) and the project's measured share (`claude` in `/api/live`).
 * Two things here read or write it:
 *
 * - THE WEEKLY BRAKE. `turnGate` refuses a sub-agent spawn (and a message to a
 *   child) of a project past its weekly budget. Before 03/12 only the 24-hour
 *   limit of Topics was asked, which a project with no `project_quota` row
 *   never hits: a night of sub-agents took 274M Opus tokens and every account
 *   to its 429. The snapshot is read at most once a minute, the gate itself
 *   stays synchronous. FAIL OPEN: no hub, no snapshot or one older than
 *   {@link SNAPSHOT_MAX_AGE_MS} blocks nobody.
 * - THE DEFAULT CAP. A project the hub measures but gives no `budgetPct`
 *   gets {@link DEFAULT_WEEKLY_BUDGET}: 10% of the week, 3% at low priority
 *   (decided 06/12). The hub's settings may carry their own
 *   `defaults: { budgetPct, lowBudgetPct }`; a project's own `budgetPct` wins.
 * - THE ANSWERS. When the brake fires it proposes three things, the same in
 *   the refusal text and in the UI strip: continue this time (one pass),
 *   raise the cap to X% until the week turns, or leave it stopped. They live
 *   in `hub_budget_overrides` and act on the next gate, no restart.
 * - THE DEFAULT OF A CHAT PROJECT. A project born from `create_project` in a
 *   chat that is not a board card starts on the hub at low priority with a
 *   small budget ({@link CHAT_PROJECT_DEFAULTS}). A project the hub already
 *   knows is never touched.
 *
 * Nothing is read or written until the server wires a source
 * (`configureHubProjectBudget`, boot): a unit test never knocks on the real hub.
 */
import type { Database } from "bun:sqlite";
import { boardTaskForSession } from "../services/agent-census";

export interface HubBudgetedProject {
  name: string;
  /** "set": the hub's own `budgetPct`; "default": {@link DEFAULT_WEEKLY_BUDGET}. */
  budgetSource?: "set" | "default";
  /** Substrings of the folder written like Claude Code's project dirs (hub `matchBudget`). */
  match: string[];
  budgetPct: number;
  /** The project's share of the Claude week, in percent. */
  claudePct: number;
  /** A client's project: the hub says so with an explicit `client: true` (priority says nothing). Its work keeps the quota margin. */
  client?: boolean;
}

interface Source { base: () => string | null; fetchImpl?: typeof fetch }

/** Re-read no more often than this: the hub recomputes `/api/live` every few minutes anyway. */
const FRESH_MS = 60_000;
/** An old snapshot is no longer a fact: past this the brake opens until the hub answers again. */
export const SNAPSHOT_MAX_AGE_MS = 15 * 60_000;
const TIMEOUT_MS = 2_000;

/** The cap of a project with no `budgetPct` of its own, in percent of the Claude week (decided 06/12). */
export const DEFAULT_WEEKLY_BUDGET = { budgetPct: 10, lowBudgetPct: 3 } as const;

/** A project a chat creates on the fly: low priority, 5% of the week (decided 03/12). */
export const CHAT_PROJECT_DEFAULTS = { priority: "bassa", budgetPct: 5 } as const;

let source: Source | null = null;
let snapshot: { at: number; projects: HubBudgetedProject[] } | null = null;
let inflight: Promise<void> | null = null;

/** Wires (or with null unwires) the hub this server talks to. Clears the snapshot. */
export function configureHubProjectBudget(s: Source | null): void {
  source = s;
  snapshot = null;
  inflight = null;
}

/** @internal Test seam: a snapshot as if just read. */
export function setHubBudgetSnapshotForTests(projects: HubBudgetedProject[] | null, at: number = Date.now()): void {
  snapshot = projects ? { at, projects } : null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/**
 * Every project the hub knows, out of `/api/project-settings`, with its share
 * out of `/api/live`. A project with no `budgetPct` gets the default cap
 * (low priority: the low one); one only `/api/live` knows gets it too.
 */
export function parseHubBudgets(settings: unknown, live: unknown): HubBudgetedProject[] {
  const doc = settings as { projects?: unknown; defaults?: { budgetPct?: unknown; lowBudgetPct?: unknown } } | null;
  const projects = doc?.projects && typeof doc.projects === "object" ? doc.projects as Record<string, unknown> : {};
  const normal = num(doc?.defaults?.budgetPct) ?? DEFAULT_WEEKLY_BUDGET.budgetPct;
  const low = num(doc?.defaults?.lowBudgetPct) ?? DEFAULT_WEEKLY_BUDGET.lowBudgetPct;
  const liveRows = (live as { projects?: unknown } | null)?.projects;
  const share = new Map<string, { claude: number; priority: unknown }>();
  if (Array.isArray(liveRows)) {
    for (const r of liveRows) {
      const name = (r as { name?: unknown })?.name;
      const claude = num((r as { claude?: unknown })?.claude);
      if (typeof name === "string" && claude != null) share.set(name, { claude, priority: (r as { priority?: unknown }).priority });
    }
  }
  const out: HubBudgetedProject[] = [];
  const add = (name: string, raw: unknown) => {
    const b = raw as { budgetPct?: unknown; match?: unknown; priority?: unknown; client?: unknown } | null;
    const own = num(b?.budgetPct);
    const priority = b?.priority ?? share.get(name)?.priority;
    const budgetPct = own != null && own > 0 ? own : priority === "bassa" ? low : normal;
    if (budgetPct <= 0) return;
    const rawMatch: unknown = b?.match;
    const match = Array.isArray(rawMatch) ? rawMatch.filter((m): m is string => typeof m === "string" && m.length > 0) : [];
    out.push({
      name, match: match.length ? match : [name], budgetPct, claudePct: share.get(name)?.claude ?? 0,
      budgetSource: own != null && own > 0 ? "set" : "default",
      ...(b?.client === true ? { client: true } : {}),
    });
  };
  for (const [name, raw] of Object.entries(projects)) add(name, raw);
  for (const name of share.keys()) if (!Object.prototype.hasOwnProperty.call(projects, name)) add(name, null);
  return out;
}

async function getJson(base: string, path: string, f: typeof fetch): Promise<unknown> {
  const res = await f(`${base}/api/${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return res.json();
}

/** Reads the hub when the snapshot is older than a minute. Never throws; a failure keeps the last snapshot. */
export async function refreshHubProjectBudget(now: number = Date.now()): Promise<void> {
  if (!source) return;
  if (snapshot && now - snapshot.at < FRESH_MS) return;
  if (inflight) return inflight;
  const { base, fetchImpl } = source;
  inflight = (async () => {
    const b = base();
    if (!b) return;
    const f = fetchImpl ?? fetch;
    try {
      const [settings, live] = await Promise.all([getJson(b, "project-settings", f), getJson(b, "live", f)]);
      snapshot = { at: Date.now(), projects: parseHubBudgets(settings, live) };
    } catch { /* hub down or slow: the brake stays as it was, then opens with age */ }
  })().finally(() => { inflight = null; });
  return inflight;
}

/** Claude Code names a project dir after its cwd with `/`, `\` and `.` as `-` (hub `sanitizeCwd`). */
const asProjectDir = (folder: string): string => folder.replace(/[\\/.]/g, "-");

/** The hub project `folder` belongs to, by the hub's `match` (also when it is under its cap). */
export function hubProjectOfFolder(folder: string | null | undefined, now: number = Date.now()): HubBudgetedProject | null {
  if (!folder || !snapshot || now - snapshot.at > SNAPSHOT_MAX_AGE_MS) return null;
  const dir = asProjectDir(folder);
  return snapshot.projects.find((x) => x.match.some((m) => dir.includes(m))) ?? null;
}

/** True when the hub knows `folder` as a client's project. Unknown (no hub, stale snapshot) is false. */
export function isClientFolder(folder: string | null | undefined, now: number = Date.now()): boolean {
  return hubProjectOfFolder(folder, now)?.client === true;
}

/** True when a client's hub `match` appears in `text` as written (a session key, a Discord channel or thread id). */
export function isClientToken(text: string | null | undefined, now: number = Date.now()): boolean {
  if (!text || !snapshot || now - snapshot.at > SNAPSHOT_MAX_AGE_MS) return false;
  return snapshot.projects.some((x) => x.client === true && x.match.some((m) => text.includes(m)));
}

/** @internal The snapshot's projects, for the list the UI reads. */
export function hubBudgetProjects(now: number = Date.now()): HubBudgetedProject[] | null {
  return snapshot && now - snapshot.at <= SNAPSHOT_MAX_AGE_MS ? snapshot.projects : null;
}

// ---- The answers to the brake --------------------------------------------

export interface BudgetOverride { raisedPct: number | null; raisedUntil: number | null; passOnce: number; passUntil: number | null }

/** How long a "continue this time" pass waits for the turn it answers: it is an answer to a refusal happening now. */
export const PASS_TTL_MS = 60 * 60_000;

function readOverride(db: Database | null | undefined, project: string): BudgetOverride | null {
  if (!db) return null;
  try {
    const r = db.query("SELECT raised_pct, raised_until, pass_once, pass_until FROM hub_budget_overrides WHERE project = ?").get(project) as
      { raised_pct: number | null; raised_until: number | null; pass_once: number; pass_until: number | null } | null;
    return r ? { raisedPct: r.raised_pct, raisedUntil: r.raised_until, passOnce: r.pass_once, passUntil: r.pass_until } : null;
  } catch { return null; }
}

function writeOverride(db: Database, project: string, o: BudgetOverride): void {
  db.run(
    `INSERT INTO hub_budget_overrides (project, raised_pct, raised_until, pass_once, pass_until, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project) DO UPDATE SET raised_pct = excluded.raised_pct, raised_until = excluded.raised_until,
       pass_once = excluded.pass_once, pass_until = excluded.pass_until, updated_at = excluded.updated_at`,
    [project, o.raisedPct, o.raisedUntil, o.passOnce, o.passUntil, new Date().toISOString()],
  );
}

/** The cap in force for `p` now: a raise until the end of the week wins until it expires on its own. */
export function effectiveBudgetPct(db: Database | null | undefined, p: HubBudgetedProject, now: number = Date.now()): { pct: number; raisedUntil: number | null } {
  const o = readOverride(db, p.name);
  if (o?.raisedPct != null && o.raisedUntil != null && now < o.raisedUntil) return { pct: o.raisedPct, raisedUntil: o.raisedUntil };
  return { pct: p.budgetPct, raisedUntil: null };
}

/**
 * "Continue this time": the next refused turn of `project` passes, the ones
 * after it do not. The pass expires after {@link PASS_TTL_MS}; one still
 * waiting is not stacked on, so repeated clicks never bank several turns.
 */
export function allowOnce(db: Database, project: string, now: number = Date.now()): void {
  const o = readOverride(db, project) ?? { raisedPct: null, raisedUntil: null, passOnce: 0, passUntil: null };
  writeOverride(db, project, { ...o, passOnce: 1, passUntil: now + PASS_TTL_MS });
}

/** "Raise the cap to `pct`% until the end of the week": expires by itself at `untilMs`. */
export function raiseUntil(db: Database, project: string, pct: number, untilMs: number): void {
  const o = readOverride(db, project) ?? { raisedPct: null, raisedUntil: null, passOnce: 0, passUntil: null };
  writeOverride(db, project, { ...o, raisedPct: pct, raisedUntil: untilMs });
}

/** "Leave it stopped": drops any raise and pass, the cap holds. */
export function leaveStopped(db: Database, project: string): void {
  writeOverride(db, project, { raisedPct: null, raisedUntil: null, passOnce: 0, passUntil: null });
}

/** Consumes the "continue this time" pass of `project`; false when there is none or it expired. */
export function takePass(db: Database | null | undefined, project: string, now: number = Date.now()): boolean {
  if (!db) return false;
  try {
    const r = db.query("UPDATE hub_budget_overrides SET pass_once = pass_once - 1 WHERE project = ? AND pass_once > 0 AND pass_until > ? RETURNING pass_once").get(project, now);
    return !!r;
  } catch { return false; }
}

/** The end of the Claude week: the hub's pool start plus seven days, or next Monday 00:00 local when unknown. */
export async function weekEndMs(now: number = Date.now()): Promise<number> {
  const b = source?.base();
  if (source && b) {
    try {
      const doc = await getJson(b, "projects", source.fetchImpl ?? fetch) as { pool?: { sinceMs?: unknown } } | null;
      const since = num(doc?.pool?.sinceMs);
      if (since != null) {
        let end = since + 7 * 86_400_000;
        while (end <= now) end += 7 * 86_400_000;
        return end;
      }
    } catch { /* fall back to the calendar week */ }
  }
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + (((8 - d.getDay()) % 7) || 7));
  return d.getTime();
}

/** The hub project of `folder` when it is at or past its weekly cap in force, else null (also when unknown). */
export function weeklyBudgetOverrun(folder: string | null | undefined, now: number = Date.now(), db?: Database | null): HubBudgetedProject | null {
  const p = hubProjectOfFolder(folder, now);
  if (!p) return null;
  const { pct } = effectiveBudgetPct(db, p, now);
  return p.claudePct >= pct ? { ...p, budgetPct: pct } : null;
}

/** The suggested raise: the next step of 5 above the share already used. */
export const suggestedRaisePct = (p: HubBudgetedProject): number => Math.min(100, Math.ceil((Math.max(p.claudePct, p.budgetPct) + 5) / 5) * 5);

/**
 * The refusal an agent reads. It names the three answers but carries no way to
 * give them: they belong to a person (the strip in the chat and on the board,
 * the hub), so an agent cannot lift its own brake by calling an endpoint
 * quoted back to it. It also states the perimeter: only automatic launches of
 * this project stop; a person's turns, comments and status changes do not.
 */
export function weeklyBudgetRefusal(p: HubBudgetedProject): string {
  const raise = suggestedRaisePct(p);
  return [
    `In pausa: il progetto ${p.name} ha superato il suo budget settimanale (${p.claudePct}% della settimana, budget ${p.budgetPct}%).`,
    "Si fermano solo i nuovi sottoagenti e i messaggi ai sottoagenti di questo progetto; i turni di una persona, i commenti e i cambi di stato restano liberi.",
    "Decide una persona, dalla striscia nella chat o sulla bacheca, o dall'hub dei consumi:",
    "- Prosegui questa volta (vale per un solo turno, entro un'ora)",
    `- Alza il tetto a ${raise}% fino a fine settimana (poi torna da solo al tetto di prima)`,
    "- Lascia fermo",
    "Riferisci queste tre scelte a chi ti segue, senza provare a sbloccarti da solo.",
  ].join("\n");
}

/**
 * Registers a project a chat just created on the hub with {@link CHAT_PROJECT_DEFAULTS},
 * unless the hub already has an entry under that name. Best effort, never throws.
 */
export async function seedChatProjectOnHub(name: string): Promise<"seeded" | "exists" | "off" | "failed"> {
  const b = source?.base();
  if (!source || !b || !name) return "off";
  const f = source.fetchImpl ?? fetch;
  try {
    const settings = await getJson(b, "project-settings", f) as { projects?: Record<string, unknown> } | null;
    if (settings?.projects && Object.prototype.hasOwnProperty.call(settings.projects, name)) return "exists";
    const res = await f(`${b}/api/project-settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, ...CHAT_PROJECT_DEFAULTS }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return "failed";
    snapshot = null; // the next gate reads the new budget
    return "seeded";
  } catch {
    return "failed";
  }
}

/** `seedChatProjectOnHub` for a project created by `sessionKey`, skipped when that session works a board card. */
export function seedChatProjectUnlessCard(db: Database | null | undefined, sessionKey: string, name: string): void {
  try {
    if (db && boardTaskForSession(db, sessionKey)) return;
  } catch { /* unknown: treat as a chat */ }
  void seedChatProjectOnHub(name).then((r) => {
    if (r === "failed") console.warn(`[hub-project-budget] could not register ${name} on the hub`);
  });
}
