/**
 * `GET /api/system/agents-health` → { problems, count, types } (T7, see `../system/health.ts`).
 *
 * The one list behind the number next to "System" in the sidebar and in the
 * Agents overview. The full read touches many files and databases (it took a
 * median 729 ms), so the last answer is served at once and refreshed behind
 * (`lib/stale-cache.ts`): a problem that was fixed is absent from the answer
 * after the refresh, a few seconds later.
 */
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { readAgents, registryHome } from "../agents/registry";
import { planSoulSplit } from "../agents/soul-sections";
import { claudeProjectsHome, discoverStoresYielding, readMemoryStoresConfig } from "../memory/stores";
import { readRolesConfig } from "../memory/roles";
import { mcpFleetStatus } from "../providers/native/mcp-fleet";
import { channelsDbPath, readChannelTitles, readTurnChannels } from "./agent-channels";
import { registryHealthInput } from "../system/registry-health";
import { LOG_LEVELS, readEngineLog, type LogLevel } from "../system/engine-log";
import { readConsistency } from "../system/consistency-read";
import { collectHealth, HEALTH_PROBLEM_TYPES, type HealthAgentInput, type HealthInput } from "../system/health";
import type { AppContext, RouteHandler } from "../types";
import { currentWakeStatus } from "../services/power-schedule";
import { createStaleCache } from "../lib/stale-cache";
import { rustFrontHealth } from "../lib/rust-front";

const BASE_SOUL = join(import.meta.dir, "..", "agents", "base", "SOUL.md");

const expandTilde = (p: string): string => p.replace(/^~(?=\/|$)/, homedir());

function personaGaps(workspace: string): string[] {
  const missing: string[] = [];
  if (!existsSync(join(workspace, "IDENTITY.md"))) missing.push("IDENTITY.md");
  if (!existsSync(join(workspace, "SOUL.md")) && !existsSync(join(workspace, "AGENTS.md"))) missing.push("SOUL.md");
  return missing;
}

/** The soul still holds sections the shared base lacks: rules that only this agent reads. */
function soulHoldsRules(workspace: string): boolean {
  const soul = join(workspace, "SOUL.md");
  if (!existsSync(soul) || !existsSync(BASE_SOUL)) return false;
  return planSoulSplit(readFileSync(soul, "utf8"), readFileSync(BASE_SOUL, "utf8"), []).moved.length > 0;
}

export function jobsInput(db: AppContext["db"]): HealthInput["jobs"] {
  const rows = db.query("SELECT id, name, action_json FROM scheduled_jobs WHERE deleted_at IS NULL AND shadow = 0").all() as Array<{ id: string; name: string; action_json: string }>;
  const jobs: HealthInput["jobs"] = [];
  for (const row of rows) {
    let action: Record<string, unknown>;
    try {
      action = JSON.parse(row.action_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (action.kind !== "agent") continue;
    // One that names no agent is not missing any: it opens a chat of its own and runs.
    const agent = action.agentId ?? action.agent;
    if (typeof agent === "string" && agent) jobs.push({ id: row.id, name: row.name, agentId: agent });
  }
  return jobs;
}

/** The front's reading, `null` with the switch off. */
function rustFrontReading(db: AppContext["db"]) {
  const row = db.query("SELECT value FROM ui_state WHERE key = 'settings'").get() as { value?: string } | null;
  return rustFrontHealth(process.env, row?.value);
}

async function readHealth(db: AppContext["db"]) {
  const home = registryHome();
  const records = readAgents(home, expandTilde);
  const agents: HealthAgentInput[] = records.map((a) => ({
    id: a.id,
    name: a.name,
    missingPersonaFiles: personaGaps(a.workspace),
    hasOwnRules: soulHoldsRules(a.workspace),
  }));
  const stores = await discoverStoresYielding(records, { claudeProjectsHome: claudeProjectsHome(), config: readMemoryStoresConfig(home) });
  const registry = registryHealthInput(home, readChannelTitles(channelsDbPath()));
  const tools = mcpFleetStatus().servers.map((s) => ({ name: s.name, ok: s.state === "ready" || s.state === "excluded", reason: s.reason }));
  const front = rustFrontReading(db);
  const problems = collectHealth({
    agents,
    stores,
    outsideSystems: readRolesConfig(home).outside,
    jobs: [...jobsInput(db), ...registry.jobs],
    chats: registry.chats,
    contradictions: registry.contradictions,
    tools,
    sharedRulesPresent: existsSync(join(home, "RULES.md")),
    consistency: readConsistency(db),
    rustFrontDown: front?.state === "error",
  });
  // With the switch off the front is not among the checks either.
  const types = Object.keys(HEALTH_PROBLEM_TYPES).filter((type) => front !== null || type !== "rust-front-down");
  return { problems, count: problems.length, types };
}

export const HEALTH_TTL_MS = 30_000;

let dropCachedHealth: () => void = () => {};

/**
 * Drops the cached list. For whoever replaces the database under the running
 * server (the e2e reset): the next read must not answer from the old rows.
 */
export function forgetSystemHealth(): void {
  dropCachedHealth();
}

export function createSystemHealthRouter(ctx: Pick<AppContext, "json" | "db">): RouteHandler {
  // 30 s, was 5: one load reads every agent and memory store on the loop
  // (~1k folders, ~3k cards), and its problems change in minutes, not seconds.
  const health = createStaleCache({ ttlMs: HEALTH_TTL_MS, timeoutMs: 30_000, firstWaitMs: 1_500, load: () => readHealth(ctx.db) });
  dropCachedHealth = () => health.delete("all");
  return async function systemHealthRouter(_req, url, pathname, method) {
    if (method !== "GET") return null;
    // The channel engine's log tail, for System > Log.
    if (pathname === "/api/system/engine-log") {
      const level = url.searchParams.get("level");
      const dbPath = channelsDbPath();
      return ctx.json(readEngineLog(registryHome(), {
        titles: readChannelTitles(dbPath),
        turnChannels: readTurnChannels(dbPath),
        agent: url.searchParams.get("agent") || undefined,
        level: LOG_LEVELS.includes(level as LogLevel) ? (level as LogLevel) : undefined,
      }));
    }
    // Scheduled wake state: whether it is on, the wake set, and why it cannot be set.
    if (pathname === "/api/system/power") return ctx.json({ scheduleWake: currentWakeStatus() });
    if (pathname !== "/api/system/agents-health") return null;
    // `?fresh=1`: the reader just fixed something (Memorie archive, the refresh
    // button). With a 30 s TTL the cached list would still show the fixed problem.
    if (url.searchParams.get("fresh") === "1") health.delete("all");
    const r = await health.get("all");
    return ctx.json({ ...r.value, ...(r.stale ? { stale: true, ageMs: r.ageMs } : {}) });
  };
}
