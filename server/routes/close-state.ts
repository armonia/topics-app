/**
 * REST of the close verdict (CHAT-CLOSE-02): the list every window reads once,
 * the agent's declaration, and the hand-over of a chat's waits. The rules live
 * in `server/close-state/`; here there is only the door.
 */
import type { AppContext, RouteHandler } from "../types";
import { CloseStateRefused, type CloseStates } from "../close-state/service";
import { isGlobalOrchestratorSession } from "../services/global-orchestrator-session";

const STATUS: Record<CloseStateRefused["code"], number> = { invalid: 400, not_found: 404, stale: 409 };

export function createCloseStateRouter(ctx: Pick<AppContext, "db" | "json" | "readJSON" | "matchRoute">, states: CloseStates): RouteHandler {
  const { db, json, readJSON, matchRoute } = ctx;

  async function answer(req: Request, pathname: string, method: string): Promise<Response | null> {
    if (pathname === "/api/close-states" && method === "GET") return json({ states: await states.all() });

    const session = matchRoute(pathname, "/api/sessions/:sessionKey/close-state");
    if (session && method === "PUT") {
      const sessionKey = decodeURIComponent(session.sessionKey!);
      if (isGlobalOrchestratorSession(db, sessionKey)) return json({ error: "the global coordinator is never closed", code: "orchestrator_topic_invariant" }, 403);
      return json({ state: states.declare(sessionKey, (await readJSON(req)) as Record<string, unknown> | null) });
    }

    const handoff = matchRoute(pathname, "/api/topics/:id/close-handoff");
    if (handoff && method === "POST") {
      const body = (await readJSON(req)) as { toTopicId?: unknown } | null;
      if (typeof body?.toTopicId !== "string" || !body.toTopicId) return json({ error: "toTopicId required", code: "invalid" }, 400);
      return json(states.handOff(handoff.id!, body.toTopicId), 201);
    }
    const undo = matchRoute(pathname, "/api/topics/:id/close-handoff/:handoffId");
    if (undo && method === "DELETE") return json(states.undoHandOff(undo.id!, undo.handoffId!));
    return null;
  }

  return async function closeStateRouter(req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    try { return await answer(req, pathname, method); } catch (err) {
      if (err instanceof CloseStateRefused) return json({ error: err.message, code: err.code }, STATUS[err.code]);
      throw err;
    }
  };
}
