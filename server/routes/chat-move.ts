/**
 * The doors of the chat move (card 43ff321b), all answered by `lib/chat-move.ts`:
 *
 *   POST /api/topics/:id/move                   {parent?, projectPath?}
 *        The interface (menu, sidebar drag, undo). A request carrying the
 *        daemon token is an agent and must name its session (`callerSessionKey`).
 *   POST /api/sessions/:sessionKey/move-chat    {topicId, parent?, projectPath?}
 *        The agents' `move_chat` tool: `:sessionKey` is the caller, as on
 *        every `/api/sessions/:key/agents/*` route. Daemon token required.
 *   GET|PUT /api/sessions/:sessionKey/move-grant  {granted}
 *        A person lets a session move chats that are not its own. Only the
 *        person's signature (`resolveRequestSigner`) grants: an agent never grants itself.
 */
import { existsSync, statSync } from "node:fs";
import type { AppContext, RouteHandler, Topic } from "../types";
import { agentAuthOk } from "../lib/agent-auth";
import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { resolveRequestSigner } from "../lib/request-signer";
import { canonicalProjectPath } from "../lib/canonical-project-path";
import { clientProjectPathRefused, CLIENT_PROJECT_PATH_ERROR } from "../lib/client-project-path";
import { hasMoveGrant, moveChat, setMoveGrant, type ChatDestination, type ChatMoveDeps, type MoveActor } from "../lib/chat-move";
import { reopenTopicFully } from "../services/archive-topic";
import { reopenDepsFor } from "./topics-ui-state";
import { isGlobalOrchestratorSession } from "../services/global-orchestrator-session";

export function createChatMoveRoutes(ctx: AppContext): RouteHandler {
  const { json, readJSON, matchRoute, db } = ctx;

  const deps: ChatMoveDeps = {
    db,
    getTopicById: ctx.getTopicById,
    topicIdsInProject: ctx.topicIdsInProject,
    getTopicBySessionKey: ctx.getTopicBySessionKey,
    saveTopic: (topic: Topic) => ctx.saveSingleTopic(topic),
    reopen: (topicId: string) => { reopenTopicFully(reopenDepsFor(ctx, ctx.broadcastToAll), topicId); },
    announce: (topicId: string) => {
      const topic = ctx.getTopicById(topicId);
      if (topic) ctx.broadcastToAll({ type: "topic:updated", topic });
    },
    isGlobalCoordinator: (sk: string) => isGlobalOrchestratorSession(db, sk),
    cwdOf: (topic: Topic) => ctx.resolveTopicCwd(topic) ?? topic.projectPath ?? process.env.HOME ?? "/",
  };

  /** The destination in a body, with the project folder checked the way PATCH /api/topics/:id checks it. */
  function destinationOf(req: Request, body: Record<string, unknown>): ChatDestination | Response {
    const to: ChatDestination = {};
    if (body.parent === null || typeof body.parent === "string") to.parent = body.parent === "" ? null : body.parent;
    if (body.projectPath === null || body.projectPath === "") to.projectPath = null;
    else if (typeof body.projectPath === "string") {
      if (clientProjectPathRefused(req, body.projectPath, ctx)) return json({ error: CLIENT_PROJECT_PATH_ERROR }, 400);
      const path = canonicalProjectPath(body.projectPath);
      let isDir = false;
      try { isDir = existsSync(path) && statSync(path).isDirectory(); } catch { /* unreadable: not a folder */ }
      if (!isDir) return json({ error: `project folder does not exist: ${path}`, code: "project_not_found" }, 400);
      to.projectPath = path;
    }
    return to;
  }

  function answer(actor: MoveActor, topicId: string, to: ChatDestination, mayWiden = false): Response {
    const res = moveChat(deps, actor, topicId, to, { mayWiden });
    if (!res.ok) return json({ error: res.error, code: res.code }, res.status);
    return json({ ok: true, topic: res.topic, undo: res.undo, changed: res.changed });
  }

  return async function chatMoveRoutes(req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    if (method === "POST") {
      const byTopic = matchRoute(pathname, "/api/topics/:id/move");
      if (byTopic) {
        const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
        const to = destinationOf(req, body);
        if (to instanceof Response) return to;
        let actor: MoveActor = { kind: "person", label: "human" };
        if (agentAuthOk(req)) {
          if (typeof body.callerSessionKey !== "string" || !body.callerSessionKey) {
            return json({ error: "an agent names its own session: callerSessionKey (string) is required", code: "caller_required" }, 400);
          }
          actor = { kind: "agent", sessionKey: body.callerSessionKey };
        } else if (resolveRequestSigner(req, db).kind !== "human") {
          // No valid agent token and no person's signature: an agent's bare curl. It used to move any chat as a person.
          return json({ error: "a person's move comes from the interface; an agent uses its credential", code: "person_only" }, 403);
        }
        return answer(actor, decodeURIComponent(byTopic.id), to, actor.kind === "person" && (await isVerifiedPerson(req, db)));
      }
      const bySession = matchRoute(pathname, "/api/sessions/:sessionKey/move-chat");
      if (bySession) {
        if (!agentAuthOk(req)) return json({ error: "unauthorized" }, 401);
        const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
        if (typeof body.topicId !== "string" || !body.topicId) return json({ error: "topicId (string) is required" }, 400);
        const to = destinationOf(req, body);
        if (to instanceof Response) return to;
        return answer({ kind: "agent", sessionKey: decodeURIComponent(bySession.sessionKey) }, body.topicId, to);
      }
    }

    const grant = matchRoute(pathname, "/api/sessions/:sessionKey/move-grant");
    if (grant && (method === "GET" || method === "PUT")) {
      const sessionKey = decodeURIComponent(grant.sessionKey);
      if (method === "GET") return json({ sessionKey, granted: hasMoveGrant(db, sessionKey) });
      const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
      if (typeof body.granted !== "boolean") return json({ error: "granted (boolean) is required" }, 400);
      // Only the direction that CONCEDES is the person's: taking a grant away is open to anyone.
      if (body.granted && (agentAuthOk(req) || !(await isVerifiedPerson(req, db)))) return json({ ...personOnlyBody("letting a session move chats"), code: "person_only" }, 403);
      setMoveGrant(db, sessionKey, body.granted, "human");
      return json({ sessionKey, granted: body.granted });
    }
    return null;
  };
}
