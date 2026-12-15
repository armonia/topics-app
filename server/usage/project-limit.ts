/**
 * A PROJECT'S 24H LIMIT (project quota).
 *
 * One row per project that ever had its limit chosen from the project menu.
 * The number a person writes is in a UNIT, and the unit is theirs to choose:
 *
 *  - `pct`: a share of ONE ACCOUNT'S WEEK, a fixed base (100 points = one week of one
 *    account, see `person-usage.ts`), so 1% = 1 point over the last 24 hours. The default;
 *  - `points`: quota points over the last 24 hours (the same number as `pct`);
 *  - `currency`: cents of spend over the last 24 hours, for accounts billed by use.
 *
 * `resolveProjectLimit` turns whatever is stored into the limit in the unit the
 * project is MEASURED in (points for `pct` and `points`, cents for `currency`),
 * so the pause gate, the meter and the menu share one comparison whatever the
 * unit. A project nobody configured uses the default of Settings (10 percent of
 * an account's week when nothing is set): "None" is a person's explicit choice.
 * The home folder (id null) and agent homes are not projects and get no default.
 *
 * This only STORES and reads the number. Nothing here pauses anything.
 */
import type { Database } from "bun:sqlite";
import { projectIdForPath } from "../../shared/board";
import { readDayQuotaAccounts, readDayQuotaPoints } from "./day-quota";

export type LimitUnit = "pct" | "points" | "currency";
export const LIMIT_UNITS: readonly LimitUnit[] = ["pct", "points", "currency"];

export interface LimitDefaults { value: number; unit: LimitUnit }
/** What is proposed when a person sets a limit, and what Settings overrides. */
export const FALLBACK_LIMIT_DEFAULTS: LimitDefaults = { value: 10, unit: "pct" };

/** What the limit conversion needs from the outside, read once per round. */
export interface LimitContext {
  /** Today's quota in points; informational only: no limit depends on it any more. */
  dayQuotaPoints: number | null;
  /** How many Claude accounts that quota is made of (each worth 100% of a week); `null` = unknown. */
  dayQuotaAccounts?: number | null;
  defaults: LimitDefaults;
  /** Ids that are not projects (agent homes): the default never applies to them. */
  noDefault?: ReadonlySet<string>;
}

export function isLimitUnit(v: unknown): v is LimitUnit {
  return typeof v === "string" && (LIMIT_UNITS as readonly string[]).includes(v);
}

export interface ProjectLimitOptions {
  /** The unit `stored` is written in. Missing = `points`, what the column held before units existed. */
  unit?: LimitUnit | null;
  ctx?: LimitContext;
}

/**
 * THE one place that turns "what is stored for a project" into the limit the
 * pause gate, the meter and the menu all use. `stored` is the row's column, or
 * `undefined` when the project has no row. `null` = no limit. The result is in
 * the project's MEASURE unit (points, or cents for `currency`).
 */
export function resolveProjectLimit(projectId: string, stored: number | null | undefined, o: ProjectLimitOptions = {}): number | null {
  if (stored === null) return null;
  let value: number;
  let unit: LimitUnit = o.unit ?? "points";
  if (stored === undefined) {
    // Nobody chose: the default of Settings applies, except to what is not a project.
    if (!o.ctx || o.ctx.noDefault?.has(projectId)) return null;
    value = o.ctx.defaults.value;
    unit = o.ctx.defaults.unit;
  } else value = stored;
  // `pct` is a share of a fixed base (one account's week), so it is already in points.
  return value;
}

/** What a row stores: `undefined` when nobody chose a limit, `null` for the choice "None". */
export function storedLimit(limit24hPct: number | null, limitNone: number): number | null | undefined {
  if (limitNone) return null;
  return limit24hPct === null ? undefined : limit24hPct;
}

/** The unit a CHOSEN number is written in: its own, else points, which is what a number meant before units existed. */
export function unitOfRow(rowUnit: string | null | undefined, _ctx?: LimitContext): LimitUnit {
  return isLimitUnit(rowUnit) ? rowUnit : "points";
}

// ── The context: day quota and defaults, read at most once in a while ────────

const CONTEXT_TTL_MS = 30_000;
let cached: { at: number; dayQuotaPoints: number | null; dayQuotaAccounts: number | null; noDefault: Set<string> } | null = null;
/** Ids seen on a reading whose folder is an agent home (not registered, so the projects table cannot say). */
const seenAgentHomes = new Set<string>();

const isAgentHome = (folder: string | null | undefined): boolean => !!folder && /[\\/]\.topics[\\/]agents[\\/]/.test(`${folder}/`);

/** Records that this project id is an agent home: it gets no default limit. */
export function noteAgentHomeProject(projectId: string, folder: string | null | undefined): void {
  if (isAgentHome(folder)) seenAgentHomes.add(projectId);
}

function readNoDefault(db: Database): Set<string> {
  const out = new Set(seenAgentHomes);
  try {
    for (const r of db.query("SELECT path FROM projects").all() as Array<{ path: string }>) if (isAgentHome(r.path)) out.add(projectIdForPath(r.path));
  } catch { /* no table: nothing is exempt */ }
  return out;
}

/** @internal Test seam: forgets the cached day quota. */
export function resetLimitContextForTests(): void { cached = null; }

function readDefaults(db: Database): LimitDefaults {
  try {
    const r = db.query("SELECT quota_default_limit AS v, quota_default_unit AS u FROM app_settings WHERE id = 1").get() as { v: number | null; u: string | null } | null;
    const value = typeof r?.v === "number" && Number.isFinite(r.v) && r.v > 0 ? r.v : FALLBACK_LIMIT_DEFAULTS.value;
    return { value, unit: isLimitUnit(r?.u) ? r.u : FALLBACK_LIMIT_DEFAULTS.unit };
  } catch { return FALLBACK_LIMIT_DEFAULTS; }
}

/** The day quota (cached half a minute: it moves with five-minute samples) and the defaults. */
export function limitContext(db: Database, nowMs: number = Date.now()): LimitContext {
  if (!cached || nowMs - cached.at > CONTEXT_TTL_MS || nowMs < cached.at) cached = { at: nowMs, dayQuotaPoints: readDayQuotaPoints(nowMs), dayQuotaAccounts: readDayQuotaAccounts(nowMs), noDefault: readNoDefault(db) };
  return { dayQuotaPoints: cached.dayQuotaPoints, dayQuotaAccounts: cached.dayQuotaAccounts, noDefault: new Set([...cached.noDefault, ...seenAgentHomes]), defaults: readDefaults(db) };
}

interface LimitRowShape { project_id?: string; limit_24h_pct: number | null; limit_none: number; limit_unit: string | null }

export interface ProjectLimitSetting {
  unit: LimitUnit;
  /** The number as the person wrote it (in `unit`); `null` = none; the default of Settings when nobody chose. */
  value: number | null;
  /** Whether a person chose (a row exists with a choice); `false` = the default of Settings applies (or none, for an agent home). */
  chosen: boolean;
  /** The limit in the measure unit (points, or cents for `currency`); `null` = no limit. */
  limit: number | null;
}

export function readProjectLimitSetting(db: Database, projectId: string, nowMs: number = Date.now()): ProjectLimitSetting {
  const ctx = limitContext(db, nowMs);
  const row = db.query("SELECT limit_24h_pct, limit_none, limit_unit FROM project_quota WHERE project_id = ?").get(projectId) as LimitRowShape | null;
  const stored = row ? storedLimit(row.limit_24h_pct, row.limit_none) : undefined;
  const unit = stored === undefined ? ctx.defaults.unit : unitOfRow(row?.limit_unit, ctx);
  return {
    unit,
    value: stored === undefined ? (ctx.noDefault?.has(projectId) ? null : ctx.defaults.value) : stored,
    chosen: stored !== undefined,
    limit: resolveProjectLimit(projectId, stored, { unit, ctx }),
  };
}

/** @internal Every project's limit by id, in the measure unit; a project missing from the map has no limit. */
export function readProjectLimits(db: Database, nowMs: number = Date.now()): { byProject: Map<string, number | null>; unitOf: (id: string) => LimitUnit} {
  const ctx = limitContext(db, nowMs);
  const rows = db.query("SELECT project_id, limit_24h_pct, limit_none, limit_unit FROM project_quota").all() as Array<Required<LimitRowShape>>;
  const byProject = new Map<string, number | null>();
  const units = new Map<string, LimitUnit>();
  for (const r of rows) {
    const stored = storedLimit(r.limit_24h_pct, r.limit_none);
    if (stored === undefined) continue;
    const unit = unitOfRow(r.limit_unit, ctx);
    units.set(r.project_id, unit);
    byProject.set(r.project_id, resolveProjectLimit(r.project_id, stored, { unit, ctx }));
  }
  return {
    byProject,
    unitOf: (id) => units.get(id) ?? ctx.defaults.unit,
  };
}

/** The limit written from the project's menu. `null` = no limit. `unit` null keeps the row's own (or the default). */
export function setProjectLimit(db: Database, projectId: string, limit: number | null, unit: LimitUnit | null = null): { measureChanged: boolean } {
  const before = readProjectLimitSetting(db, projectId).unit;
  const prev = db.query("SELECT limit_unit FROM project_quota WHERE project_id = ?").get(projectId) as { limit_unit: string | null } | null;
  const nextUnit = unit ?? (isLimitUnit(prev?.limit_unit) ? prev!.limit_unit : null);
  db.run(
    `INSERT INTO project_quota (project_id, limit_24h_pct, limit_none, limit_unit, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET limit_24h_pct = excluded.limit_24h_pct, limit_none = excluded.limit_none, limit_unit = excluded.limit_unit, updated_at = excluded.updated_at`,
    [projectId, limit, limit === null ? 1 : 0, nextUnit, new Date().toISOString()],
  );
  // Points and percent measure the same thing; currency measures cents. A "Continua" ceiling
  // written in the old measure means nothing in the new one, so it goes with the change.
  const measureChanged = (before === "currency") !== ((nextUnit ?? before) === "currency");
  if (measureChanged) db.run("UPDATE project_quota SET continued_until_pct = NULL WHERE project_id = ?", [projectId]);
  return { measureChanged };
}
