/**
 * Global app-settings store (env-var audit, Phase B).
 *
 * A single row (migration 054) holding the behaviour TOGGLES promoted out of
 * env vars: default provider, per-provider model/effort/max-tokens, permission/
 * approval modes, and the claude-code enable flag. Secrets/bootstrap/build/test/
 * debug env vars are NOT here (see docs/ENV.md).
 *
 * Resolution everywhere is `setting ?? env ?? default`:
 *   • a value SET from the UI (non-null column) wins — the live control surface;
 *   • otherwise the env var is honoured as a fallback (unchanged bootstrap);
 *   • otherwise the built-in default.
 * Columns start NULL, so before the user touches Settings the behaviour is
 * byte-for-byte what it was when everything read env directly.
 *
 * The store degrades safely: if the DB isn't initialised (some unit tests, very
 * early boot) reads return an all-null row, so resolution falls straight through
 * to env → default and nothing throws. The HTTP GET does not degrade: it reads
 * through `readAppSettings`, which throws, because a client cannot tell an
 * all-null row that failed from one that was never touched.
 */

import { getDatabase } from "../../scripts/lib/db/db";
import { normalizePreJobAwakeMinutes } from "./power-schedule";
import { warnDeprecatedEnv } from "../lib/env-alias";
import { SUBAGENT_MODELS } from "../lib/subagent-launch";
import {
  OUTPUT_LANGUAGES,
  type OutputLanguage,
  DISCORD_DETAIL_LEVELS,
  type DiscordDetailLevel,
  AGENT_RUNTIMES,
  DEFAULT_AGENT_RUNTIME,
  type AgentRuntime,
} from "../../shared/types";
import { normalizeWorktreeRoot } from "../lib/worktree-root-setting";
import { parseReservedAskClasses, type AskClass } from "../../shared/ask-class";
import { parseOwnerNames } from "../../shared/waits-on-person";
import {
  CARGO_TARGET_MODES,
  DEFAULT_CARGO_TARGET_MODE,
  DEFAULT_GC_FOREIGN_MODE,
  DEFAULT_WORKTREE_ABANDON_DAYS,
  DEFAULT_WORKTREE_DISK_FLOOR_GB,
  DEFAULT_WORKTREE_MAX_PER_PROJECT,
  DEFAULT_WORKTREE_QUARANTINE_DAYS,
  GC_FOREIGN_MODES,
  CLAUDE_WORKTREE_HOOK_MODES,
  DEFAULT_CLAUDE_WORKTREE_HOOK_MODE,
  type ClaudeWorktreeHookMode,
  WORKTREE_ABANDON_DAYS_RANGE,
  WORKTREE_QUARANTINE_DAYS_RANGE,
  WORKTREE_DISK_FLOOR_RANGE,
  WORKTREE_MAX_PER_PROJECT_RANGE,
  clampInto,
  type CargoTargetMode,
  type GcForeignMode,
} from "../../shared/worktree-settings";
import {
  DEFAULT_MEM_GATE_COMPRESSOR_PCT,
  DEFAULT_MEM_GATE_FREE_MB,
  DEFAULT_MEM_GATE_PRESSURE_LEVEL,
  DEFAULT_MEM_GATE_SWAP_GROWTH_MB,
  DEFAULT_MEM_GATE_SWAP_GROWTH_MIN,
  MEM_GATE_COMPRESSOR_PCT_RANGE,
  MEM_GATE_FREE_MB_RANGE,
  MEM_GATE_PRESSURE_LEVEL_RANGE,
  MEM_GATE_SWAP_GROWTH_MB_RANGE,
  MEM_GATE_SWAP_GROWTH_MIN_RANGE,
} from "../../shared/memory-gate-settings";
import type { MacMemoryPressureThresholds } from "./mac-memory-pressure-gate";
import { DEFAULT_COMMAND_MAX_MINUTES } from "../../shared/setting-defaults";

import type { AppSettings } from "./app-settings-shape";

export type { AppSettings };

const EMPTY: AppSettings = {
  aiProvider: null,
  claudeModel: null,
  claudeMaxTokens: null,
  claudeEffort: null,
  openaiModel: null,
  openaiMaxTokens: null,
  codexModel: null,
  codexReasoningEffort: null,
  museModel: null,
  claudeCodePermissionMode: null,
  codexApprovalMode: null,
  claudeCodeEnabled: null,
  outputLanguage: null,
  discordPresenceEnabled: null,
  discordDetailLevel: null,
  agentRuntime: null,
  profilePublishCost: null,
  profileShareToken: null,
  turnCheckpointsEnabled: null,
  keepAwakeEnabled: null,
  heatControlEnabled: null,
  preJobAwakeMinutes: null,
  scheduleWakeEnabled: null,
  calendarEnabled: null,
  calendarFeedUrl: null,
  calendarRefreshMinutes: null,
  calendarHorizonDays: null,
  browserStoreCacheReapEnabled: null,
  browserStoreReapEnabled: null,
  browserStoreReapAfterDays: null,
  agentBinPaths: null,
  firstRunDoneAt: null,
  securityAlertsProjectId: null,
  topicsCheck: null,
  scheduledDelivery: null,
  mailboxes: null,
  worktreeRoot: null,
  worktreeMaxPerProject: null,
  worktreeDiskFloorGb: null,
  cargoTargetMode: null,
  gcForeign: null,
  worktreeGcMode: null,
  worktreeAbandonDays: null,
  claudeWorktreeHooks: null,
  worktreeQuarantineDays: null,
  commandMaxMinutes: null,
  timeZone: null, productionCheckout: null,
  quotaDefaultLimit: null,
  quotaDefaultUnit: null,
  subagentCapUnit: null,
  subagentChildCap: null,
  subagentChainCap: null,
  subagentParentCap: null,
  taskSubagentModel: null,
  sessionDefaultProvider: null,
  sessionDefaultModel: null,
  sessionDefaultEffort: null,
  sessionDefaultFast: null,
  ownerNames: null,
  reservedAskClasses: null,
  dockCount: null,
  finishedSeenAfterHours: null,
  finishedSessionPhrases: null,
  relayedTurnOpenings: null,
  decisionMarkers: null,
  machineHealth: null,
  processReaper: null,
  agentDeletableFolders: null,
  defaultPermissionPolicy: null,
  memGateCompressorPct: null,
  memGatePressureLevel: null,
  memGateFreeMb: null,
  memGateSwapGrowthMb: null,
  memGateSwapGrowthMin: null,
};

interface Row {
  ai_provider: string | null;
  claude_model: string | null;
  claude_max_tokens: number | null;
  claude_effort: string | null;
  openai_model: string | null;
  openai_max_tokens: number | null;
  codex_model: string | null;
  codex_reasoning_effort: string | null;
  muse_model: string | null;
  claude_code_permission_mode: string | null;
  codex_approval_mode: string | null;
  claude_code_enabled: number | null;
  output_language: string | null;
  discord_presence_enabled: number | null;
  discord_detail_level: string | null;
  agent_runtime: string | null;
  profile_publish_cost: number | null;
  profile_share_token: string | null;
  turn_checkpoints_enabled: number | null;
  keep_awake_enabled: number | null;
  heat_control_enabled: number | null;
  pre_job_awake_minutes: number | null;
  schedule_wake_enabled: number | null;
  calendar_enabled: number | null;
  calendar_feed_url: string | null;
  calendar_refresh_minutes: number | null;
  calendar_horizon_days: number | null;
  browser_store_cache_reap_enabled: number | null;
  browser_store_reap_enabled: number | null;
  browser_store_reap_after_days: number | null;
  agent_bin_paths: string | null;
  first_run_done_at: string | null;
  security_alerts_project_id: string | null;
  topics_check_json: string | null;
  scheduled_delivery_json: string | null;
  mailboxes_json: string | null;
  worktree_root: string | null;
  worktree_max_per_project: number | null;
  worktree_disk_floor_gb: number | null;
  cargo_target_mode: string | null;
  gc_foreign: string | null;
  worktree_gc_mode: string | null;
  worktree_abandon_days: number | null;
  claude_worktree_hooks: string | null;
  worktree_quarantine_days: number | null;
  command_max_minutes: number | null;
  time_zone: string | null; production_checkout: string | null;
  quota_default_limit: number | null;
  quota_default_unit: string | null;
  subagent_cap_unit: string | null;
  subagent_child_cap: number | null;
  subagent_chain_cap: number | null;
  subagent_parent_cap: number | null;
  task_subagent_model: string | null;
  session_default_provider: string | null;
  session_default_model: string | null;
  session_default_effort: string | null;
  session_default_fast: number | null;
  owner_names_json: string | null;
  reserved_ask_classes_json: string | null;
  dock_count: string | null;
  finished_seen_after_hours: number | null;
  finished_session_phrases: string | null;
  relayed_turn_openings: string | null;
  decision_markers: string | null;
  machine_health_json: string | null;
  process_reaper_json: string | null;
  agent_deletable_folders: string | null;
  default_permission_policy: string | null;
  mem_gate_compressor_pct: number | null;
  mem_gate_pressure_level: number | null;
  mem_gate_free_mb: number | null;
  mem_gate_swap_growth_mb: number | null;
  mem_gate_swap_growth_min: number | null;
}

function rowToSettings(r: Row): AppSettings {
  return {
    aiProvider: r.ai_provider ?? null,
    claudeModel: r.claude_model ?? null,
    claudeMaxTokens: r.claude_max_tokens ?? null,
    claudeEffort: r.claude_effort ?? null,
    openaiModel: r.openai_model ?? null,
    openaiMaxTokens: r.openai_max_tokens ?? null,
    codexModel: r.codex_model ?? null,
    codexReasoningEffort: r.codex_reasoning_effort ?? null,
    museModel: r.muse_model ?? null,
    claudeCodePermissionMode: r.claude_code_permission_mode ?? null,
    codexApprovalMode: r.codex_approval_mode ?? null,
    claudeCodeEnabled:
      r.claude_code_enabled == null ? null : r.claude_code_enabled === 1,
    outputLanguage: r.output_language ?? null,
    discordPresenceEnabled:
      r.discord_presence_enabled == null ? null : r.discord_presence_enabled === 1,
    discordDetailLevel: r.discord_detail_level ?? null,
    agentRuntime: r.agent_runtime ?? null,
    profilePublishCost:
      r.profile_publish_cost == null ? null : r.profile_publish_cost === 1,
    profileShareToken: r.profile_share_token ?? null,
    turnCheckpointsEnabled:
      r.turn_checkpoints_enabled == null ? null : r.turn_checkpoints_enabled === 1,
    keepAwakeEnabled:
      r.keep_awake_enabled == null ? null : r.keep_awake_enabled === 1,
    heatControlEnabled:
      r.heat_control_enabled == null ? null : r.heat_control_enabled === 1,
    preJobAwakeMinutes: r.pre_job_awake_minutes ?? null,
    scheduleWakeEnabled:
      r.schedule_wake_enabled == null ? null : r.schedule_wake_enabled === 1,
    calendarEnabled: r.calendar_enabled == null ? null : r.calendar_enabled === 1,
    calendarFeedUrl: r.calendar_feed_url ?? null,
    calendarRefreshMinutes: r.calendar_refresh_minutes ?? null,
    calendarHorizonDays: r.calendar_horizon_days ?? null,
    browserStoreCacheReapEnabled:
      r.browser_store_cache_reap_enabled == null ? null : r.browser_store_cache_reap_enabled === 1,
    browserStoreReapEnabled:
      r.browser_store_reap_enabled == null ? null : r.browser_store_reap_enabled === 1,
    browserStoreReapAfterDays: r.browser_store_reap_after_days ?? null,
    agentBinPaths: r.agent_bin_paths ?? null,
    firstRunDoneAt: r.first_run_done_at ?? null,
    securityAlertsProjectId: r.security_alerts_project_id ?? null,
    topicsCheck: r.topics_check_json ?? null,
    scheduledDelivery: r.scheduled_delivery_json ?? null,
    mailboxes: r.mailboxes_json ?? null,
    worktreeRoot: r.worktree_root ?? null,
    worktreeMaxPerProject: r.worktree_max_per_project ?? null,
    worktreeDiskFloorGb: r.worktree_disk_floor_gb ?? null,
    cargoTargetMode: r.cargo_target_mode ?? null,
    gcForeign: r.gc_foreign ?? null,
    worktreeGcMode: r.worktree_gc_mode ?? null,
    worktreeAbandonDays: r.worktree_abandon_days ?? null,
    claudeWorktreeHooks: r.claude_worktree_hooks ?? null,
    worktreeQuarantineDays: r.worktree_quarantine_days ?? null,
    commandMaxMinutes: r.command_max_minutes ?? null,
    timeZone: r.time_zone ?? null,
    productionCheckout: r.production_checkout ?? null,
    quotaDefaultLimit: r.quota_default_limit ?? null,
    quotaDefaultUnit: r.quota_default_unit ?? null,
    subagentCapUnit: r.subagent_cap_unit ?? null,
    subagentChildCap: r.subagent_child_cap ?? null,
    subagentChainCap: r.subagent_chain_cap ?? null,
    subagentParentCap: r.subagent_parent_cap ?? null,
    taskSubagentModel: r.task_subagent_model ?? null,
    sessionDefaultProvider: r.session_default_provider ?? null,
    sessionDefaultModel: r.session_default_model ?? null,
    sessionDefaultEffort: r.session_default_effort ?? null,
    sessionDefaultFast: r.session_default_fast == null ? null : r.session_default_fast === 1,
    ownerNames: r.owner_names_json ?? null,
    reservedAskClasses: r.reserved_ask_classes_json ?? null,
    dockCount: r.dock_count ?? null,
    finishedSeenAfterHours: r.finished_seen_after_hours ?? null,
    finishedSessionPhrases: r.finished_session_phrases ?? null,
    relayedTurnOpenings: r.relayed_turn_openings ?? null,
    decisionMarkers: r.decision_markers ?? null,
    machineHealth: r.machine_health_json ?? null,
    processReaper: r.process_reaper_json ?? null,
    agentDeletableFolders: r.agent_deletable_folders ?? null,
    defaultPermissionPolicy: r.default_permission_policy ?? null,
    memGateCompressorPct: r.mem_gate_compressor_pct ?? null,
    memGatePressureLevel: r.mem_gate_pressure_level ?? null,
    memGateFreeMb: r.mem_gate_free_mb ?? null,
    memGateSwapGrowthMb: r.mem_gate_swap_growth_mb ?? null,
    memGateSwapGrowthMin: r.mem_gate_swap_growth_min ?? null,
  };
}

/**
 * Read the singleton settings row, and THROW when it cannot be read (database
 * not open, table missing, a busy or failing SELECT). A missing row is not a
 * failure: no write can have reached it (`updateAppSettings` only UPDATEs id 1),
 * so all-null is the truth.
 *
 * This is the reader for `GET /api/app-settings`. On the wire NULL means "never
 * touched", and for level 1 of the cleanup of closed browsers' data never touched
 * means ON (`shared/browser-store-reap.ts`): a failed read answered as all-null
 * would turn a stored OFF into a permission to delete.
 */
export function readAppSettings(): AppSettings {
  const row = getDatabase()
    .query(
        `SELECT ai_provider, claude_model, claude_max_tokens, claude_effort,
                openai_model, openai_max_tokens, codex_model, codex_reasoning_effort,
                muse_model,
                claude_code_permission_mode, codex_approval_mode, claude_code_enabled,
                output_language, discord_presence_enabled, discord_detail_level,
                agent_runtime, profile_publish_cost, profile_share_token,
                turn_checkpoints_enabled, keep_awake_enabled, heat_control_enabled, pre_job_awake_minutes, schedule_wake_enabled, agent_bin_paths,
                calendar_enabled, calendar_feed_url,
                calendar_refresh_minutes, calendar_horizon_days,
                browser_store_cache_reap_enabled, browser_store_reap_enabled,
                browser_store_reap_after_days, first_run_done_at, security_alerts_project_id, topics_check_json, scheduled_delivery_json, mailboxes_json,
                worktree_root, worktree_max_per_project, worktree_disk_floor_gb,
                cargo_target_mode, gc_foreign, worktree_gc_mode, worktree_abandon_days, claude_worktree_hooks,
                worktree_quarantine_days, command_max_minutes, time_zone, quota_default_limit, quota_default_unit, subagent_cap_unit, subagent_child_cap, subagent_chain_cap, subagent_parent_cap, task_subagent_model,
                session_default_provider, session_default_model, session_default_effort, session_default_fast,
                owner_names_json, reserved_ask_classes_json, dock_count, finished_seen_after_hours, production_checkout, finished_session_phrases, relayed_turn_openings, decision_markers, machine_health_json, process_reaper_json, agent_deletable_folders, default_permission_policy,
                mem_gate_compressor_pct, mem_gate_pressure_level, mem_gate_free_mb, mem_gate_swap_growth_mb, mem_gate_swap_growth_min
           FROM app_settings WHERE id = 1`,
    )
    .get() as Row | null;
  return row ? rowToSettings(row) : { ...EMPTY };
}

/**
 * Read the singleton settings row. Returns all-null if the DB isn't ready or
 * the read fails, which for the server's own resolvers is the safe answer
 * (`setting ?? env ?? default`). Not for the wire: see `readAppSettings`.
 */
export function getAppSettings(): AppSettings {
  try {
    return readAppSettings();
  } catch {
    // DB not open, or table missing (migration not applied in a bare test DB).
    return { ...EMPTY };
  }
}

// Column map: JS key → SQL column. Also the allowlist of writable settings.
const COLUMNS: Record<keyof AppSettings, string> = {
  aiProvider: "ai_provider",
  claudeModel: "claude_model",
  claudeMaxTokens: "claude_max_tokens",
  claudeEffort: "claude_effort",
  openaiModel: "openai_model",
  openaiMaxTokens: "openai_max_tokens",
  codexModel: "codex_model",
  codexReasoningEffort: "codex_reasoning_effort",
  museModel: "muse_model",
  claudeCodePermissionMode: "claude_code_permission_mode",
  codexApprovalMode: "codex_approval_mode",
  claudeCodeEnabled: "claude_code_enabled",
  outputLanguage: "output_language",
  discordPresenceEnabled: "discord_presence_enabled",
  discordDetailLevel: "discord_detail_level",
  agentRuntime: "agent_runtime",
  profilePublishCost: "profile_publish_cost",
  profileShareToken: "profile_share_token",
  turnCheckpointsEnabled: "turn_checkpoints_enabled",
  keepAwakeEnabled: "keep_awake_enabled",
  heatControlEnabled: "heat_control_enabled",
  preJobAwakeMinutes: "pre_job_awake_minutes",
  scheduleWakeEnabled: "schedule_wake_enabled",
  calendarEnabled: "calendar_enabled",
  calendarFeedUrl: "calendar_feed_url",
  calendarRefreshMinutes: "calendar_refresh_minutes",
  calendarHorizonDays: "calendar_horizon_days",
  browserStoreCacheReapEnabled: "browser_store_cache_reap_enabled",
  browserStoreReapEnabled: "browser_store_reap_enabled",
  browserStoreReapAfterDays: "browser_store_reap_after_days",
  agentBinPaths: "agent_bin_paths",
  firstRunDoneAt: "first_run_done_at",
  securityAlertsProjectId: "security_alerts_project_id",
  topicsCheck: "topics_check_json",
  scheduledDelivery: "scheduled_delivery_json",
  mailboxes: "mailboxes_json",
  worktreeRoot: "worktree_root",
  worktreeMaxPerProject: "worktree_max_per_project",
  worktreeDiskFloorGb: "worktree_disk_floor_gb",
  cargoTargetMode: "cargo_target_mode",
  gcForeign: "gc_foreign",
  worktreeGcMode: "worktree_gc_mode",
  worktreeAbandonDays: "worktree_abandon_days",
  claudeWorktreeHooks: "claude_worktree_hooks",
  worktreeQuarantineDays: "worktree_quarantine_days",
  commandMaxMinutes: "command_max_minutes",
  timeZone: "time_zone",
  productionCheckout: "production_checkout",
  quotaDefaultLimit: "quota_default_limit",
  quotaDefaultUnit: "quota_default_unit",
  subagentCapUnit: "subagent_cap_unit",
  subagentChildCap: "subagent_child_cap",
  subagentChainCap: "subagent_chain_cap",
  subagentParentCap: "subagent_parent_cap",
  taskSubagentModel: "task_subagent_model",
  sessionDefaultProvider: "session_default_provider",
  sessionDefaultModel: "session_default_model",
  sessionDefaultEffort: "session_default_effort",
  sessionDefaultFast: "session_default_fast",
  ownerNames: "owner_names_json",
  reservedAskClasses: "reserved_ask_classes_json",
  dockCount: "dock_count",
  finishedSeenAfterHours: "finished_seen_after_hours",
  finishedSessionPhrases: "finished_session_phrases",
  relayedTurnOpenings: "relayed_turn_openings",
  decisionMarkers: "decision_markers",
  machineHealth: "machine_health_json",
  processReaper: "process_reaper_json",
  agentDeletableFolders: "agent_deletable_folders",
  defaultPermissionPolicy: "default_permission_policy",
  memGateCompressorPct: "mem_gate_compressor_pct",
  memGatePressureLevel: "mem_gate_pressure_level",
  memGateFreeMb: "mem_gate_free_mb",
  memGateSwapGrowthMb: "mem_gate_swap_growth_mb",
  memGateSwapGrowthMin: "mem_gate_swap_growth_min",
};

const BOOLEAN_KEYS = new Set<keyof AppSettings>([
  "claudeCodeEnabled", "discordPresenceEnabled", "profilePublishCost", "turnCheckpointsEnabled",
  "keepAwakeEnabled", "heatControlEnabled", "scheduleWakeEnabled", "calendarEnabled", "browserStoreCacheReapEnabled", "browserStoreReapEnabled",
  "sessionDefaultFast",
]);

/** Patch the singleton row: only keys in `patch` change, `null` clears one (back to env/default). */
export function updateAppSettings(patch: Partial<AppSettings>): AppSettings {
  const db = getDatabase();
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, col] of Object.entries(COLUMNS) as Array<[keyof AppSettings, string]>) {
    if (!(key in patch)) continue;
    const v = patch[key];
    sets.push(`${col} = ?`);
    // Booleans live in INTEGER columns and bun:sqlite cannot bind a bool: convert.
    if (BOOLEAN_KEYS.has(key)) {
      values.push(v == null ? null : v ? 1 : 0);
    } else {
      values.push((v as string | number | null) ?? null);
    }
  }
  if (sets.length > 0) {
    sets.push("updated_at = ?");
    values.push(new Date().toISOString());
    db.query(`UPDATE app_settings SET ${sets.join(", ")} WHERE id = 1`).run(...values);
  }
  return getAppSettings();
}

// Resolvers: setting ?? env ?? default, one per promoted knob.

function firstNonEmpty(...vals: Array<string | null | undefined>): string | undefined {
  for (const v of vals) {
    if (v != null && v !== "") return v;
  }
  return undefined;
}

/** Default provider name: setting → AI_PROVIDER → undefined (caller decides). */
export function resolveAiProvider(s = getAppSettings()): string | undefined {
  return firstNonEmpty(s.aiProvider, process.env.AI_PROVIDER);
}

export function resolveClaudeModel(s = getAppSettings()): string | undefined {
  return firstNonEmpty(s.claudeModel, process.env.CLAUDE_MODEL);
}

/**
 * Il modello di claude-code. Stava dentro `providers/index.ts` come helper
 * privato, quindi era leggibile SOLO alla costruzione del provider: cambiare il
 * default in Impostazioni non aveva effetto fino al riavvio del server. Qui sta
 * accanto ai suoi fratelli ed è chiamabile anche allo spawn, come già fa
 * `resolveClaudeEffort`.
 *
 * `CLAUDE_CODE_MODEL` è un alias deprecato di `CLAUDE_MODEL`: si onora ancora,
 * con l'avviso una-tantum, ma perde contro la scelta esplicita in Impostazioni.
 */
export function resolveClaudeCodeModel(s = getAppSettings()): string | undefined {
  if (s.claudeModel) return s.claudeModel;
  const legacy = process.env.CLAUDE_CODE_MODEL;
  if (legacy) {
    warnDeprecatedEnv("CLAUDE_CODE_MODEL", "CLAUDE_MODEL");
    return legacy;
  }
  return process.env.CLAUDE_MODEL || undefined;
}

export function resolveClaudeMaxTokens(s = getAppSettings()): number | undefined {
  if (s.claudeMaxTokens != null) return s.claudeMaxTokens;
  const env = process.env.CLAUDE_MAX_TOKENS;
  return env ? parseInt(env, 10) : undefined;
}

export function resolveOpenaiModel(s = getAppSettings()): string | undefined {
  return firstNonEmpty(s.openaiModel, process.env.OPENAI_MODEL);
}

export function resolveOpenaiMaxTokens(s = getAppSettings()): number | undefined {
  if (s.openaiMaxTokens != null) return s.openaiMaxTokens;
  const env = process.env.OPENAI_MAX_TOKENS;
  return env ? parseInt(env, 10) : undefined;
}

export function resolveCodexModel(s = getAppSettings()): string | undefined {
  return firstNonEmpty(s.codexModel, process.env.CODEX_MODEL);
}

export function resolveMuseModel(s = getAppSettings()): string | undefined {
  return firstNonEmpty(s.museModel, process.env.MUSE_MODEL);
}

export function resolveClaudeCodePermissionMode(s = getAppSettings()): string | undefined {
  return firstNonEmpty(s.claudeCodePermissionMode, process.env.CLAUDE_CODE_PERMISSION_MODE);
}

/** Muse approval mode, validated to the known union (auto|full-access). Env-only:
 *  no Settings knob in this change — `MUSE_APPROVAL_MODE=full-access` opts the
 *  machine into bypass, anything else stays sandboxed. */
export function resolveMuseApprovalMode(): "auto" | "full-access" | undefined {
  const raw = firstNonEmpty(process.env.MUSE_APPROVAL_MODE);
  if (raw === "auto" || raw === "full-access") return raw;
  if (raw) {
    console.warn(
      `[app-settings] Ignoring invalid Muse approval mode '${raw}' (expected 'auto' | 'full-access')`,
    );
  }
  return undefined;
}

/** Codex approval mode, validated to the known union (auto|full-access). */
export function resolveCodexApprovalMode(
  s = getAppSettings(),
): "auto" | "full-access" | undefined {
  const raw = firstNonEmpty(s.codexApprovalMode, process.env.CODEX_APPROVAL_MODE);
  if (raw === "auto" || raw === "full-access") return raw;
  if (raw) {
    console.warn(
      `[app-settings] Ignoring invalid Codex approval mode '${raw}' (expected 'auto' | 'full-access')`,
    );
  }
  return undefined;
}

/**
 * Whether claude-code should be force-enabled. Setting wins; else the legacy
 * `CLAUDE_CODE_ENABLED === "true"` env. Returns false when neither forces it
 * (the caller still auto-detects the CLI).
 */
export function resolveClaudeCodeEnabled(s = getAppSettings()): boolean {
  if (s.claudeCodeEnabled != null) return s.claudeCodeEnabled;
  return process.env.CLAUDE_CODE_ENABLED === "true";
}

/** Claude effort override from settings (null when unset — env/config decide). */
export function settingClaudeEffort(s = getAppSettings()): string | null {
  return s.claudeEffort ?? null;
}

/** Codex reasoning-effort override from settings (null when unset). */
export function settingCodexReasoningEffort(s = getAppSettings()): string | null {
  return s.codexReasoningEffort ?? null;
}

/**
 * La lingua in cui il modello deve rispondere (migration 087).
 *
 * A differenza dei fratelli qui sopra NON ha un env di ripiego, di proposito:
 * è una preferenza di persona, presa da un selettore, non un parametro di
 * bootstrap — e un `TOPICS_OUTPUT_LANGUAGE` nell'ambiente di launchd sarebbe
 * una seconda verità che nessuno vede in Impostazioni.
 *
 * Un valore fuori scala (riga scritta a mano, DB di un'altra versione) torna
 * `'auto'`: sbagliare lingua è peggio che non sceglierne una.
 */
export function resolveOutputLanguage(s = getAppSettings()): OutputLanguage {
  const raw = (s.outputLanguage ?? "").trim().toLowerCase();
  return (OUTPUT_LANGUAGES as readonly string[]).includes(raw)
    ? (raw as OutputLanguage)
    : "auto";
}

/**
 * Topics pubblica il tuo stato su Discord? (migration 102)
 *
 * Come `resolveOutputLanguage`, e per lo stesso motivo, NON ha un env di
 * ripiego: è una scelta di persona presa da un interruttore, e un
 * `TOPICS_DISCORD_PRESENCE` nell'ambiente di launchd sarebbe una seconda verità
 * che non compare in Impostazioni. Non deciso = spento, che è l'unico default
 * accettabile per qualcosa che parla di te a degli sconosciuti.
 */
export function resolveDiscordPresenceEnabled(s = getAppSettings()): boolean {
  return s.discordPresenceEnabled === true;
}

/**
 * Quanto di quello stato si vede. Un valore fuori scala (riga scritta a mano,
 * DB di un'altra versione) NON cade su `detailed`: cade sul livello di mezzo,
 * che è il default. Sbagliare verso il più riservato è l'unico verso in cui un
 * controllo di privacy può sbagliare.
 */
export function resolveDiscordDetailLevel(s = getAppSettings()): DiscordDetailLevel {
  const raw = (s.discordDetailLevel ?? "").trim().toLowerCase();
  return (DISCORD_DETAIL_LEVELS as readonly string[]).includes(raw)
    ? (raw as DiscordDetailLevel)
    : "activity";
}

/**
 * Con quale meccanica si esegue un agente: `cli` o `jcode`.
 *
 * Ha un env di ripiego, al contrario dei due qui sopra, e la differenza è
 * voluta: lingua e presence sono preferenze di PERSONA, questa è una scelta di
 * MACCHINA. Un `TOPICS_AGENT_RUNTIME=jcode` nell'ambiente è esattamente ciò che
 * serve per misurare le due meccaniche una contro l'altra (il bench lancia il
 * server con il suo ambiente, non con il DB dell'utente) e per portare la
 * scelta su una macchina piccola senza aprire la UI.
 *
 * L'impostazione VINCE sull'env: chi ha scelto in Impostazioni ha scelto dopo.
 *
 * DUE DOMANDE, DUE RISPOSTE DIVERSE, ed è il punto delicato di questa funzione.
 *
 *   • Nessuno ha scelto (colonna vuota, env assente) → `DEFAULT_AGENT_RUNTIME`,
 *     cioè `jcode`. È il caso della stragrande maggioranza: chi non ha aperto
 *     Impostazioni non sta chiedendo il sistema vecchio, semplicemente non ha
 *     un'opinione, e su una macchina che fa pageout con otto agenti la risposta
 *     giusta a «non ho un'opinione» è il gradino che costa due ordini di
 *     grandezza in meno.
 *
 *   • Qualcuno ha scritto qualcosa che non capiamo (riga a mano, DB di un'altra
 *     versione, env con un refuso) → `cli`, sempre. Qui c'è UNA VOLONTÀ, e non
 *     si riesce a leggerla: promuovere un refuso al runtime nuovo significa
 *     mandare agenti veri su una meccanica che nessuno ha chiesto. Sul dubbio
 *     si torna al sistema che c'è sempre stato.
 *
 * Sembra un'incoerenza (due ripieghi opposti nella stessa funzione) ed è invece
 * la differenza fra «scegli tu» e «ho scritto male»: la prima è una delega, la
 * seconda un errore, e a un errore non si risponde alzando la posta.
 */
export function resolveAgentRuntime(s = getAppSettings()): AgentRuntime {
  const written = s.agentRuntime ?? process.env.TOPICS_AGENT_RUNTIME ?? null;
  // Nessuno ha scritto niente: è una delega, non un errore.
  if (written === null || written.trim() === "") return DEFAULT_AGENT_RUNTIME;
  const raw = written.trim().toLowerCase();
  return (AGENT_RUNTIMES as readonly string[]).includes(raw)
    ? (raw as AgentRuntime)
    : "cli";
}

/**
 * Automatic per-turn checkpoints: on, or off?
 *
 * No env fallback, and that is deliberate. The two settings above that have one
 * are machine choices; this one writes into a git repository that belongs to a
 * person, once per turn, and the only acceptable answer to "nobody decided" is
 * NO. `=== true` means an explicit yes in Settings, nothing else.
 */
export function resolveTurnCheckpointsEnabled(s = getAppSettings()): boolean {
  return s.turnCheckpointsEnabled === true;
}

/** Keep-awake switch: NULL (never touched) is ON, only an explicit off disables it. */
export function resolveKeepAwakeEnabled(s = getAppSettings()): boolean {
  return s.keepAwakeEnabled !== false;
}

/** Minutes of keep-awake before the next scheduled job: NULL is 0 (off), clamped to the maximum. */
export function resolvePreJobAwakeMinutes(s = getAppSettings()): number {
  return normalizePreJobAwakeMinutes(s.preJobAwakeMinutes);
}

/** Topics slows work down by itself when the computer is busy (`machine-heat.ts`). Unset = on. */
export function resolveHeatControlEnabled(s = getAppSettings()): boolean {
  return s.heatControlEnabled !== false;
}

/** Scheduled wake switch: only an explicit yes turns it on (it runs pmset through sudo). */
export function resolveScheduleWakeEnabled(s = getAppSettings()): boolean {
  return s.scheduleWakeEnabled === true;
}


/**
 * The model that overrides a sub-agent's profile when it is spawned inside a
 * board task (`resolveSubagentLaunch`'s `taskSubagentModel` input). Null when
 * never set, or set to something `SUBAGENT_MODELS` does not know: an
 * installation typing a stale alias into Settings must not silently floor
 * every card's sub-agent onto the CLI default instead.
 */
export function resolveTaskSubagentModel(s = getAppSettings()): string | null {
  const raw = (s.taskSubagentModel ?? "").trim();
  if (!raw) return null;
  return (SUBAGENT_MODELS as readonly string[]).includes(raw.toLowerCase()) ? raw.toLowerCase() : null;
}

// The worktree, owner-name, ask-class and command-cap resolvers live in their own module.
// ---------------------------------------------------------------------------
// Worktree settings (change worktree-standard, T1). Like `resolveTurnCheckpoints
// Enabled`, none has an env fallback: they are machine preferences taken from
// one form. The one exception, `TOPICS_WORKTREES_DIR`, is the root's own
// override and is applied by `worktreeRootDir`, which exists for test isolation.
// ---------------------------------------------------------------------------

/**
 * The root chosen in Settings, or null for "the default". A value written by
 * hand that is not an absolute folder outside the temp areas is ignored, never
 * promoted: creating checkouts in a surprising place is worse than creating
 * them where they always were.
 */
export function resolveWorktreeRootSetting(s = getAppSettings()): string | null {
  const raw = s.worktreeRoot;
  if (raw == null || raw.trim() === "") return null;
  return normalizeWorktreeRoot(raw);
}

export function resolveWorktreeMaxPerProject(s = getAppSettings()): number {
  return clampInto(s.worktreeMaxPerProject, WORKTREE_MAX_PER_PROJECT_RANGE, DEFAULT_WORKTREE_MAX_PER_PROJECT);
}

/** Free GB under which the dispatcher stops admitting cards (replaces the old constant, which is now the default). */
export function resolveWorktreeDiskFloorGb(s = getAppSettings()): number {
  return clampInto(s.worktreeDiskFloorGb, WORKTREE_DISK_FLOOR_RANGE, DEFAULT_WORKTREE_DISK_FLOOR_GB);
}

/** The macOS pressure gate's thresholds: each setting, else its default (`shared/memory-gate-settings.ts`). */
export function resolveMacMemoryGateThresholds(s = getAppSettings()): MacMemoryPressureThresholds {
  return {
    pressureLevel: clampInto(s.memGatePressureLevel, MEM_GATE_PRESSURE_LEVEL_RANGE, DEFAULT_MEM_GATE_PRESSURE_LEVEL),
    freeMB: clampInto(s.memGateFreeMb, MEM_GATE_FREE_MB_RANGE, DEFAULT_MEM_GATE_FREE_MB),
    compressorPct: clampInto(s.memGateCompressorPct, MEM_GATE_COMPRESSOR_PCT_RANGE, DEFAULT_MEM_GATE_COMPRESSOR_PCT),
    swapGrowthMB: clampInto(s.memGateSwapGrowthMb, MEM_GATE_SWAP_GROWTH_MB_RANGE, DEFAULT_MEM_GATE_SWAP_GROWTH_MB),
    swapGrowthMin: clampInto(s.memGateSwapGrowthMin, MEM_GATE_SWAP_GROWTH_MIN_RANGE, DEFAULT_MEM_GATE_SWAP_GROWTH_MIN),
  };
}

export function resolveCargoTargetMode(s = getAppSettings()): CargoTargetMode {
  const raw = (s.cargoTargetMode ?? "").trim().toLowerCase();
  return (CARGO_TARGET_MODES as readonly string[]).includes(raw) ? (raw as CargoTargetMode) : DEFAULT_CARGO_TARGET_MODE;
}

/** An unknown or empty value falls back to the default (`merged`); only an explicit `off` looks without acting. */
export function resolveGcForeign(s = getAppSettings()): GcForeignMode {
  const raw = (s.gcForeign ?? "").trim().toLowerCase();
  return (GC_FOREIGN_MODES as readonly string[]).includes(raw) ? (raw as GcForeignMode) : DEFAULT_GC_FOREIGN_MODE;
}

/** The names a waits line may carry; empty = none declared. */
export function resolveOwnerNames(s = getAppSettings()): string[] {
  return parseOwnerNames(s.ownerNames);
}

/** The ask classes the install reserves; empty = a `human_ask` needs no class. */
export function resolveReservedAskClasses(s = getAppSettings()): AskClass[] {
  return parseReservedAskClasses(s.reservedAskClasses);
}

/** Minutes a background command may run: the setting, else 10. 0 = no cap. */
export { DEFAULT_COMMAND_MAX_MINUTES };
export function resolveCommandMaxMinutes(s = getAppSettings()): number {
  const n = s.commandMaxMinutes;
  if (n == null || !Number.isFinite(n) || n < 0) return DEFAULT_COMMAND_MAX_MINUTES;
  return Math.min(Math.floor(n), 24 * 60);
}

export function resolveWorktreeQuarantineDays(s = getAppSettings()): number {
  return clampInto(s.worktreeQuarantineDays, WORKTREE_QUARANTINE_DAYS_RANGE, DEFAULT_WORKTREE_QUARANTINE_DAYS);
}

/** Setting, then `TOPICS_WORKTREE_ABANDON_DAYS` (the old knob), then 7. */
export function resolveWorktreeAbandonDays(s = getAppSettings(), env: NodeJS.ProcessEnv = process.env): number {
  if (s.worktreeAbandonDays != null) {
    return clampInto(s.worktreeAbandonDays, WORKTREE_ABANDON_DAYS_RANGE, DEFAULT_WORKTREE_ABANDON_DAYS);
  }
  const fromEnv = env.TOPICS_WORKTREE_ABANDON_DAYS;
  if (fromEnv != null && fromEnv.trim() !== "" && Number.isFinite(Number(fromEnv))) {
    return clampInto(Number(fromEnv), WORKTREE_ABANDON_DAYS_RANGE, DEFAULT_WORKTREE_ABANDON_DAYS);
  }
  return DEFAULT_WORKTREE_ABANDON_DAYS;
}

/**
 * The worktree hooks of the Claude sessions Topics launches. Unlike `gcForeign`
 * the default is ON: the hook only decides WHERE a worktree is born (under the
 * root, where the cleanup sees it, instead of inside the project's checkout),
 * removes nothing it did not archive, and still creates the worktree when the
 * server is down. Only an explicit `off` turns it off.
 */
export function resolveClaudeWorktreeHooks(s = getAppSettings()): ClaudeWorktreeHookMode {
  const raw = (s.claudeWorktreeHooks ?? "").trim().toLowerCase();
  return (CLAUDE_WORKTREE_HOOK_MODES as readonly string[]).includes(raw) ? (raw as ClaudeWorktreeHookMode) : DEFAULT_CLAUDE_WORKTREE_HOOK_MODE;
}
