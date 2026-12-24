/**
 * THE WEEKLY BUDGETS, as the UI and the agents read and answer them (USAGE-33).
 *
 * - `GET /api/usage/weekly-budgets`: every Topics project with the hub project
 *   it spends, its share of the Claude week and the cap in force (the hub's
 *   own, the default, or a raise until the end of the week). The selector shows
 *   "9% of 15%", the strip shows the three answers when `over`. With
 *   `?session=<key>` it also names `sessionPath`, the folder whose week that
 *   session spends: a card's chat running in an agent home shows the strip of
 *   its board's project (`usage/budget-attribution.ts`).
 * - `POST /api/usage/weekly-budgets/:project/continue | raise | leave`: the
 *   three answers to the brake. They act on the next gate, no restart. They are
 *   the person's: an agent that could POST here would lift its own brake. The
 *   same rule covers the hub's `project-settings` write (`routes/hub.ts`).
 */
import type { Database } from "bun:sqlite";
import { isPersonForOwnSetting, personOnlyBody } from "../lib/person-signature";
import {
  allowOnce, effectiveBudgetPct, hubBudgetProjects, hubProjectOfFolder, leaveStopped, raiseUntil,
  refreshHubProjectBudget, suggestedRaisePct, weekEndMs,
} from "../usage/hub-project-budget";
import { budgetFolderForSession } from "../usage/budget-attribution";
import type { WeeklyBudgetRow, WeeklyBudgetsResponse } from "../../shared/usage-shapes";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The rows of the GET, out of the Topics projects and the hub snapshot. */
export function weeklyBudgetRows(db: Database, now: number = Date.now()): WeeklyBudgetRow[] {
  if (!hubBudgetProjects(now)) return [];
  let projects: { id: string; path: string }[] = [];
  try { projects = db.query("SELECT id, path FROM projects WHERE archived = 0").all() as { id: string; path: string }[]; } catch { return []; }
  const rows: WeeklyBudgetRow[] = [];
  for (const p of projects) {
    const hub = hubProjectOfFolder(p.path, now);
    if (!hub) continue;
    const { pct, raisedUntil } = effectiveBudgetPct(db, hub, now);
    rows.push({
      projectId: p.id, path: p.path, hubProject: hub.name, usedPct: hub.claudePct, capPct: pct, baseCapPct: hub.budgetPct,
      capSource: raisedUntil ? "raised" : hub.budgetSource ?? "set", raisedUntil, over: hub.claudePct >= pct,
      suggestedRaisePct: suggestedRaisePct({ ...hub, budgetPct: pct }),
    });
  }
  return rows;
}

export async function weeklyBudgetsRoute(db: Database, req: Request, method: string, pathname: string): Promise<Response | null> {
  if (pathname === "/api/usage/weekly-budgets" && method === "GET") {
    await refreshHubProjectBudget();
    const session = new URL(req.url).searchParams.get("session");
    const body: WeeklyBudgetsResponse = { projects: weeklyBudgetRows(db) };
    if (session) body.sessionPath = budgetFolderForSession(db, session, null);
    return json(body);
  }
  const m = /^\/api\/usage\/weekly-budgets\/([^/]+)\/(continue|raise|leave)$/.exec(pathname);
  if (!m || method !== "POST") return null;
  if (!(await isPersonForOwnSetting(req, db))) return json(personOnlyBody("answering the weekly budget brake"), 403);
  const project = decodeURIComponent(m[1]!);
  if (m[2] === "continue") { allowOnce(db, project); return json({ ok: true }); }
  if (m[2] === "leave") { leaveStopped(db, project); return json({ ok: true }); }
  const body = await req.json().catch(() => ({})) as { pct?: unknown };
  const pct = typeof body.pct === "number" ? body.pct : Number(body.pct);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return json({ error: "pct between 1 and 100" }, 400);
  const until = await weekEndMs();
  raiseUntil(db, project, pct, until);
  return json({ ok: true, until });
}
