/**
 * The default session profile on the server (card 2e4d42e3): where its two
 * layers are read and written, and how a new chat is born from it. The shape
 * and the resolution order are `shared/session-defaults.ts`.
 *
 *   global  = four `app_settings.session_default_*` columns plus the existing
 *             `task_subagent_model` (one setting, not two);
 *   project = five nullable `projects.session_default_*` columns.
 */
import type { Database } from "bun:sqlite";
import { EFFORT_TIERS } from "../../shared/effort";
import { resolveSessionDefaults, type SessionDefaults } from "../../shared/session-defaults";
import { SUBAGENT_MODELS } from "../../shared/subagent-models";
import { getAppSettings, resolveTaskSubagentModel } from "../services/app-settings";
import type { AppSettings } from "../services/app-settings-shape";

/** The global layer, as the app settings hold it. */
export function appSessionDefaults(s: AppSettings = getAppSettings()): SessionDefaults {
  return {
    provider: s.sessionDefaultProvider ?? null,
    model: s.sessionDefaultModel ?? null,
    effort: s.sessionDefaultEffort ?? null,
    fast: s.sessionDefaultFast ?? null,
    subagentModel: resolveTaskSubagentModel(s),
  };
}

interface ProjectDefaultsRow {
  session_default_provider: string | null;
  session_default_model: string | null;
  session_default_effort: string | null;
  session_default_fast: number | null;
  session_default_subagent_model: string | null;
}

const PROJECT_COLUMNS = `session_default_provider, session_default_model, session_default_effort,
  session_default_fast, session_default_subagent_model`;

function rowToDefaults(row: ProjectDefaultsRow): SessionDefaults {
  return {
    provider: row.session_default_provider ?? null,
    model: row.session_default_model ?? null,
    effort: row.session_default_effort ?? null,
    fast: row.session_default_fast == null ? null : row.session_default_fast === 1,
    subagentModel: row.session_default_subagent_model ?? null,
  };
}

/** The project's override, or null when the project does not exist. A read
 *  that fails (a bare test DB without the columns) answers null too: the
 *  global layer then decides alone, which is the safe side. */
export function projectSessionDefaults(db: Database, projectId: string): SessionDefaults | null {
  try {
    const row = db.query(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = ?`).get(projectId) as ProjectDefaultsRow | null;
    return row ? rowToDefaults(row) : null;
  } catch {
    return null;
  }
}

/** Same, looked up by the project's folder (a topic knows its path, not its id). */
export function projectSessionDefaultsForPath(db: Database, projectPath: string | null | undefined): SessionDefaults | null {
  if (!projectPath) return null;
  try {
    const row = db.query(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE path = ? AND archived = 0`).get(projectPath) as ProjectDefaultsRow | null;
    return row ? rowToDefaults(row) : null;
  } catch {
    return null;
  }
}

/** What the API answers: both layers and their resolution. */
export interface SessionDefaultsView {
  app: SessionDefaults;
  project: SessionDefaults | null;
  defaults: SessionDefaults;
}

export function sessionDefaultsView(project: SessionDefaults | null, app: SessionDefaults = appSessionDefaults()): SessionDefaultsView {
  return { app, project, defaults: resolveSessionDefaults(project, app) };
}

/**
 * Validates a PATCH of the project layer. Each present field is a value or
 * null (null = follow the global layer); an absent field is left alone. The
 * rules are the global layer's, so a project cannot hold what Settings would
 * refuse.
 */
export function parseSessionDefaultsPatch(
  body: unknown,
  providerNames: Set<string>,
): { ok: true; patch: Partial<SessionDefaults> } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "body required" };
  const b = body as Record<string, unknown>;
  const patch: Partial<SessionDefaults> = {};
  const text = (key: "provider" | "model" | "effort" | "subagentModel", allow?: readonly string[]): string | null => {
    const v = b[key];
    if (v === undefined) return null;
    if (v === null || v === "") { patch[key] = null; return null; }
    if (typeof v !== "string") return `${key} must be a string or null`;
    const val = key === "model" ? v.trim().slice(0, 200) : v.trim().toLowerCase();
    if (!val) { patch[key] = null; return null; }
    if (allow && !allow.includes(val)) return `${key} must be one of: ${allow.join(", ")}`;
    patch[key] = val;
    return null;
  };
  const errors = [
    text("provider", [...providerNames]),
    text("model"),
    text("effort", EFFORT_TIERS),
    text("subagentModel", SUBAGENT_MODELS),
  ].filter((e): e is string => e !== null);
  if (b.fast !== undefined) {
    if (b.fast === null || typeof b.fast === "boolean") patch.fast = b.fast;
    else errors.push("fast must be a boolean or null");
  }
  return errors.length ? { ok: false, error: errors.join("; ") } : { ok: true, patch };
}

/** Writes the present fields of `patch` on the project row. False = no such project. */
export function writeProjectSessionDefaults(db: Database, projectId: string, patch: Partial<SessionDefaults>): boolean {
  const current = projectSessionDefaults(db, projectId);
  if (!current) return false;
  const next = { ...current, ...patch };
  db.query(
    `UPDATE projects SET session_default_provider = ?, session_default_model = ?, session_default_effort = ?,
       session_default_fast = ?, session_default_subagent_model = ? WHERE id = ?`,
  ).run(next.provider, next.model, next.effort, next.fast == null ? null : next.fast ? 1 : 0, next.subagentModel, projectId);
  return true;
}

/** What a create request named for itself; absent fields are the ones a default may fill. */
export interface NewTopicChoice {
  provider: string | null;
  model: string | null;
  effort: string | null;
  fast: boolean | null;
}

/**
 * The provider, model, effort and Fast a NEW topic is born with: what the
 * request named, and for the rest the resolved profile.
 *
 * A default model and effort belong to the default engine. When the request
 * names another engine (or names one while the profile names none), they
 * would be an id that engine may not know, so
 * they are not applied: the request's engine then starts on its own default.
 * An effort outside the topic scale is dropped for the same reason.
 */
export function applySessionDefaultsToNewTopic(req: NewTopicChoice, defaults: SessionDefaults): NewTopicChoice {
  const provider = req.provider ?? defaults.provider;
  const sameEngine = req.provider === null || req.provider === defaults.provider;
  const effortDefault = defaults.effort && (EFFORT_TIERS as readonly string[]).includes(defaults.effort) ? defaults.effort : null;
  return {
    provider,
    model: req.model ?? (sameEngine ? defaults.model : null),
    effort: req.effort ?? (sameEngine ? effortDefault : null),
    fast: req.fast ?? (sameEngine ? defaults.fast : null),
  };
}

/** The sub-agent model of the profile for a spawn: the project's own choice,
 *  else the global one. Null = the agent profile decides. */
export function resolveSubagentModelFor(db: Database, projectId: string | null): string | null {
  const project = projectId ? projectSessionDefaults(db, projectId) : null;
  return resolveSessionDefaults(project, { subagentModel: resolveTaskSubagentModel() }).subagentModel;
}
