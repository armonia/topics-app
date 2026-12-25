import type { Database } from "bun:sqlite";
import type { TaskService } from "../tasks";
import type { createTasksShared } from "./shared";
import { GLOBAL_SETTINGS_KEY } from "./shared";
import { budgetShare, clampGlobalCap, type GlobalDispatchCap, type GlobalCapPatch } from "../../../shared/board";
import { checksMemFloorGB } from "../../../shared/checks-memory-floor";
import { readGlobalCap, readSpendCaps, readChecksMemFloorGB } from "../dispatch-capacity";
import { projectIsPaused } from "../project-pause";

/** Board-wide dispatch settings: global cap, spend caps, memory floor and the spend ledger. */
export function createDispatchSettingsMethods(db: Database, shared: ReturnType<typeof createTasksShared>): Pick<TaskService, "getGlobalAutoDispatch" | "setGlobalAutoDispatch" | "getGlobalCap" | "setGlobalCap" | "getSpendCaps" | "setSpendCaps" | "projectPaused" | "getChecksMemFloorGB" | "setChecksMemFloorGB" | "agentSpend" | "agentTokens24h" | "agentSpendClearsAt"> {
  const { now, readGlobalDispatch } = shared;

  return {
    getGlobalAutoDispatch(): boolean {
      return readGlobalDispatch();
    },

    setGlobalAutoDispatch(on: boolean): boolean {
      try { db.prepare("UPDATE app_settings SET auto_dispatch = ?").run(on ? 1 : 0); } catch { /* minimal schema: see readGlobalDispatch */ }
      // The global cap still lives on the '*' row: it is seeded here with an
      // explicit 2, as before, or flipping the switch would leave it at the legacy
      // column's default of 5.
      db.prepare("INSERT OR IGNORE INTO board_settings (project_id, max_agents) VALUES (?, 2)").run(GLOBAL_SETTINGS_KEY);
      return readGlobalDispatch();
    },

    getGlobalCap(): GlobalDispatchCap {
      // One read for two callers: the dispatcher tick and the spawn's core quota
      // (`agent-job-quota.ts`) must read the SAME cap, NULL included: see
      // `readGlobalCap`.
      return readGlobalCap(db);
    },

    setGlobalCap(patch: GlobalCapPatch): GlobalDispatchCap {
      db.prepare("INSERT OR IGNORE INTO board_settings (project_id, max_agents) VALUES (?, 3)").run(GLOBAL_SETTINGS_KEY);
      if (patch.auto !== undefined) {
        db.prepare("UPDATE board_settings SET max_agents_auto = ? WHERE project_id = ?").run(patch.auto ? 1 : 0, GLOBAL_SETTINGS_KEY);
      }
      if (patch.max !== undefined) {
        // `clampGlobalCap`, not `clampInt(…, 1, 20)`: the zero of "no cap" must
        // reach the DB as it is. Clamping to 1 turned it into the tightest cap
        // possible, the opposite of the setting that was asked for.
        db.prepare("UPDATE board_settings SET max_agents = ? WHERE project_id = ?").run(clampGlobalCap(patch.max), GLOBAL_SETTINGS_KEY);
      }
      if (patch.mode !== undefined) {
        // Only the two spellings the type allows reach the column: anything else
        // would be read back as `count` by `capMode` anyway, and a row that says
        // one thing and means another is the kind of drift this repo has paid for.
        db.prepare("UPDATE board_settings SET max_agents_mode = ? WHERE project_id = ?")
          .run(patch.mode === "resources" ? "resources" : "count", GLOBAL_SETTINGS_KEY);
      }
      // The budget is clamped on the way IN, with the same reader the gate and
      // the slider use, so the value on disk is the value that applies: a field
      // that accepts 5 and enforces 0.95 lies to whoever filled it in.
      if (patch.budgetShare !== undefined) {
        db.prepare("UPDATE board_settings SET machine_budget_share = ? WHERE project_id = ?")
          .run(budgetShare({ budgetShare: patch.budgetShare }), GLOBAL_SETTINGS_KEY);
      }
      return this.getGlobalCap();
    },

    getSpendCaps(): { perTaskCents: number; perDayCents: number } {
      // Same row and same read as the concurrency cap: see `readSpendCaps`. Zero
      // (and NULL, on a db that does not have the column yet) = unlimited, which
      // is the state a fresh install is born in.
      return readSpendCaps(db);
    },

    projectPaused(projectId: string | null): boolean {
      // One indexed row read, never a quota recomputation (project quota brake).
      return projectIsPaused(db, projectId);
    },

    setSpendCaps(patch: { perTaskCents?: number; perDayCents?: number }): { perTaskCents: number; perDayCents: number } {
      db.prepare("INSERT OR IGNORE INTO board_settings (project_id, max_agents) VALUES (?, 3)").run(GLOBAL_SETTINGS_KEY);
      // No upper clamp and no minimum other than zero: the cap is a figure a
      // person chooses, and the only value the code interprets is zero (= off). A
      // negative one would be a cap that blocks everything without saying so, so
      // it counts as zero.
      const clean = (v: number) => Math.max(0, Math.trunc(Number.isFinite(v) ? v : 0));
      if (patch.perTaskCents !== undefined) {
        db.prepare("UPDATE board_settings SET agent_cost_cap_cents = ? WHERE project_id = ?")
          .run(clean(patch.perTaskCents), GLOBAL_SETTINGS_KEY);
      }
      if (patch.perDayCents !== undefined) {
        db.prepare("UPDATE board_settings SET agent_cost_cap_cents_24h = ? WHERE project_id = ?")
          .run(clean(patch.perDayCents), GLOBAL_SETTINGS_KEY);
      }
      return this.getSpendCaps();
    },

    getChecksMemFloorGB(): number {
      // Same row and same read as the concurrency cap. NULL (and a db without
      // the column) reads as the DEFAULT and never as zero: zero is the owner
      // switching the brake off, and a missing migration must not say that for
      // them — see `readChecksMemFloorGB`.
      return readChecksMemFloorGB(db);
    },

    setChecksMemFloorGB(gb: number): number {
      db.prepare("INSERT OR IGNORE INTO board_settings (project_id, max_agents) VALUES (?, 3)").run(GLOBAL_SETTINGS_KEY);
      // Clamped on the way IN with the same reader the brake and the field use,
      // so the value on disk is the value that applies: a field that accepts 40
      // and enforces 16 lies to whoever filled it in.
      db.prepare("UPDATE board_settings SET checks_mem_floor_gb = ? WHERE project_id = ?")
        .run(checksMemFloorGB({ checksMemFloorGB: gb }), GLOBAL_SETTINGS_KEY);
      return this.getChecksMemFloorGB();
    },

    agentSpend(): { cents24h: number; centsTotal: number; unpricedCostTokens24h: number; unpricedCostTokensTotal: number } {
      // The dated ledger, read in two cuts. Wide `catch`: a db without the table
      // yet (minimal harness) has to read "nothing spent", not bring down the
      // route that draws the board header.
      try {
        const since = new Date(Date.parse(now()) - 24 * 60 * 60 * 1000).toISOString();
        const w = db.prepare(
          "SELECT COALESCE(SUM(cents), 0) AS c, COALESCE(SUM(unpriced_cost_tokens), 0) AS u FROM agent_spend WHERE at >= ?",
        ).get(since) as { c: number; u: number } | null;
        const t = db.prepare(
          "SELECT COALESCE(SUM(cents), 0) AS c, COALESCE(SUM(unpriced_cost_tokens), 0) AS u FROM agent_spend",
        ).get() as { c: number; u: number } | null;
        return {
          cents24h: Math.max(0, Math.trunc(w?.c ?? 0)),
          centsTotal: Math.max(0, Math.trunc(t?.c ?? 0)),
          unpricedCostTokens24h: Math.max(0, Math.trunc(w?.u ?? 0)),
          unpricedCostTokensTotal: Math.max(0, Math.trunc(t?.u ?? 0)),
        };
      } catch {
        return { cents24h: 0, centsTotal: 0, unpricedCostTokens24h: 0, unpricedCostTokensTotal: 0 };
      }
    },

    agentTokens24h(): number {
      try {
        const since = new Date(Date.parse(now()) - 24 * 60 * 60 * 1000).toISOString();
        const r = db.prepare(
          `SELECT SUM(COALESCE(s.cents * 1.0 * t.agent_tokens / NULLIF(t.agent_cost_cents, 0), 0) + s.unpriced_cost_tokens) AS n
           FROM agent_spend s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.at >= ?`,
        ).get(since) as { n: number | null } | null;
        return Math.max(0, Math.round(r?.n ?? 0));
      } catch { return 0; }
    },

    agentSpendClearsAt(capCents: number): number | null {
      // The oldest rows leave the window one at a time: the queue restarts when
      // the ones still inside it sum to less than the cap.
      try {
        const day = 24 * 60 * 60 * 1000;
        const since = new Date(Date.parse(now()) - day).toISOString();
        const rows = db.prepare("SELECT at, cents FROM agent_spend WHERE at >= ? ORDER BY at").all(since) as Array<{ at: string; cents: number }>;
        let inside = rows.reduce((sum, r) => sum + r.cents, 0);
        if (inside < capCents) return null;
        for (const r of rows) {
          inside -= r.cents;
          if (inside < capCents) return Date.parse(r.at) + day;
        }
        return null;
      } catch {
        return null;
      }
    }
  };
}
