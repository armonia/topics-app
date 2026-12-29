/**
 * REST of the Plan (Project -> Area -> Milestone -> Card -> Sources). Logic is
 * in `services/plan.ts` (big cards: `plan-big-card.ts`, `plan-forecast.ts`); this
 * file only routes and maps errors.
 * No route touches the cards: linking or deleting in the Plan never changes the board.
 */
import { goalsView } from "../../shared/plan";
import type { AppContext, RouteHandler } from "../types";
import {
  PlanError, addSource, buildPlan, createArea, createMilestone, deleteArea, deleteMilestone,
  deleteSource, linkTask, unlinkTask, updateArea, updateMilestone,
} from "../services/plan";
import { createPlanForecaster, type PlanForecaster } from "../services/plan-forecast";
import { listBigCards, saveBigCard } from "../services/plan-big-card";
import { addVersionComment, listVersionComments } from "../services/plan-version-comments";
import { resolveRequestSigner } from "../lib/request-signer";

const fail = (json: AppContext["json"], e: unknown): Response => {
  if (e instanceof PlanError) {
    return json({ error: e.message, code: e.code }, e.code === "not_found" ? 404 : e.code === "conflict" ? 409 : 400);
  }
  throw e;
};

/** The agent's door to the big cards of ITS board; the tasks router proves the session and names the project. */
export function sessionBigCards(
  ctx: Pick<AppContext, "db" | "json">, projectId: string, method: string, url: URL, body: unknown,
): Response | null {
  try {
    if (method === "GET") return ctx.json({ bigCards: listBigCards(ctx.db, projectId, url.searchParams.get("title") ?? undefined) });
    if (method === "PUT") return ctx.json({ bigCard: saveBigCard(ctx.db, projectId, (body ?? {}) as Record<string, unknown>) });
    return null;
  } catch (e) { return fail(ctx.json, e); }
}

export function createPlanRouter(ctx: AppContext, opts?: { listProjectDirs?: () => string[]; forecaster?: PlanForecaster }): RouteHandler {
  const { db, json, readJSON, matchRoute } = ctx;
  const forecaster = opts?.forecaster ?? createPlanForecaster(db);
  const body = async (req: Request): Promise<Record<string, unknown>> => {
    try {
      const b = await readJSON(req);
      return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
    } catch { return {}; }
  };

  return async function planRouter(req, url, pathname, method) {
    if (!pathname.startsWith("/api/plan")) return null;
    try {
      if (pathname === "/api/plan" && method === "GET") {
        const p = url.searchParams;
        let knownDirs: string[] = [];
        try { knownDirs = opts?.listProjectDirs?.() ?? []; } catch { /* best-effort: names fall back to the registered ones */ }
        const tree = buildPlan(db, { projectId: p.get("projectId") ?? undefined, includeDone: p.get("includeDone") === "1", knownDirs });
        // `view=goals`: what the board's goal cards need, a fraction of the whole tree.
        return json(p.get("view") === "goals" ? goalsView(tree) : tree);
      }
      if (pathname === "/api/plan/forecast" && method === "GET") {
        const projectId = url.searchParams.get("projectId");
        const title = url.searchParams.get("title");
        if (!projectId || !title) return json({ error: "projectId and title are required", code: "invalid_input" }, 400);
        const forecast = forecaster.read(projectId, title);
        return forecast ? json(forecast) : json({ error: "big card not found", code: "not_found" }, 404);
      }
      if (pathname === "/api/plan/comments" && method === "GET") {
        return json({ comments: listVersionComments(db, url.searchParams.get("projectId"), url.searchParams.get("title")) });
      }
      if (pathname === "/api/plan/comments" && method === "POST") {
        const input = await body(req);
        const { comment, title } = addVersionComment(db, resolveRequestSigner(req, db).author, input, ctx.isPathAllowed);
        ctx.broadcastToAll({ type: "plan:comment", projectId: comment.projectId, title });
        return json(comment, 201);
      }
      if (pathname === "/api/plan/big-cards") {
        const b = method === "PUT" ? await body(req) : null;
        const projectId = url.searchParams.get("projectId") ?? (typeof b?.projectId === "string" ? b.projectId : "");
        if (!projectId) return json({ error: "projectId is required", code: "invalid_input" }, 400);
        return sessionBigCards(ctx, projectId, method, url, b);
      }

      if (pathname === "/api/plan/areas" && method === "POST") return json(createArea(db, await body(req)), 201);
      const area = matchRoute(pathname, "/api/plan/areas/:id");
      if (area && method === "PATCH") return json(updateArea(db, area.id, await body(req)));
      if (area && method === "DELETE") { deleteArea(db, area.id); return json({ ok: true }); }

      if (pathname === "/api/plan/milestones" && method === "POST") return json(createMilestone(db, await body(req)), 201);
      const ms = matchRoute(pathname, "/api/plan/milestones/:id");
      if (ms && method === "PATCH") return json(updateMilestone(db, ms.id, await body(req)));
      if (ms && method === "DELETE") { deleteMilestone(db, ms.id); return json({ ok: true }); }

      const link = matchRoute(pathname, "/api/plan/links/:taskId");
      if (link && method === "PUT") { linkTask(db, link.taskId, (await body(req)).milestoneId); return json({ ok: true }); }
      if (link && method === "DELETE") { unlinkTask(db, link.taskId); return json({ ok: true }); }

      if (pathname === "/api/plan/sources" && method === "POST") return json(addSource(db, await body(req)), 201);
      const src = matchRoute(pathname, "/api/plan/sources/:id");
      if (src && method === "DELETE") { deleteSource(db, src.id); return json({ ok: true }); }
      return null;
    } catch (e) { return fail(json, e); }
  };
}
