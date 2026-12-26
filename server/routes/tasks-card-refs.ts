/**
 * ONE place where the card an agent names becomes a full id (KANBAN-SHORT-TASK-ID-01).
 *
 * `list_tasks` prints the 8-character id, so every tool that takes a card id has
 * to take that one too. The tasks router runs this before it dispatches: the
 * handlers below see full ids only, and a new tool that names a card in the path
 * or in one of `CARD_REF_FIELDS` needs nothing of its own.
 */
import type { Database } from "bun:sqlite";
import type { AppContext } from "../types";
import { resolveTaskIdRef } from "../lib/task-id-prefix";

/** The body fields that name a card on the agent routes. */
export const CARD_REF_FIELDS = ["task_id", "parent_task_id", "blocked_by_task_id", "blockedByTaskId", "until_task_id"] as const;

const AGENT_PATH = /^(\/api\/(sessions|orchestrator-sessions)\/([^/]+)\/(?:tasks|mail-waits))(?:\/([^/]+))?(\/.*)?$/;
const BY_ID_PATH = /^(\/api\/all-boards\/tasks\/)([^/]+)$/;

interface CardRefDeps {
  db: Database;
  json: (body: unknown, status?: number) => Response;
  readJSON: AppContext["readJSON"];
}

interface CardRefSessions {
  provenSession: (req: Request, sessionKey: string) => { projectId: string } | Response;
  provenGlobalOrchestrator: (req: Request, sessionKey: string) => unknown;
}

export function createCardRefs({ db, json, readJSON }: CardRefDeps) {
  /** Bodies already rewritten: a request's body can only be read once. */
  const resolvedBodies = new WeakMap<Request, unknown>();

  return {
    readJSON: (async (req) => (resolvedBodies.has(req) ? resolvedBodies.get(req) : readJSON(req))) as AppContext["readJSON"],

    /**
     * The pathname with its card id in full, or the 409 that lists the candidates
     * of an ambiguous one. An unproven caller is left to the route's own refusal,
     * so no candidate is ever listed to it.
     */
    async resolve(req: Request, pathname: string, method: string, sessions: CardRefSessions): Promise<string | Response> {
      const byId = method === "GET" ? BY_ID_PATH.exec(pathname) : null;
      if (byId) {
        const hit = resolveTaskIdRef(db, decodeURIComponent(byId[2]!));
        return "conflict" in hit ? json(hit.conflict, 409) : `${byId[1]}${encodeURIComponent(hit.id)}`;
      }
      const agent = AGENT_PATH.exec(pathname);
      if (!agent) return pathname;
      const [, base, surface, key, ref, rest = ""] = agent;
      let scope: string | undefined;
      if (surface === "sessions") {
        const sess = sessions.provenSession(req, decodeURIComponent(key!));
        if (sess instanceof Response) return pathname;
        scope = sess.projectId;
      } else if (sessions.provenGlobalOrchestrator(req, decodeURIComponent(key!)) instanceof Response) {
        return pathname;
      }

      let path = pathname;
      // `mail-waits/:waitId` is a wait, not a card.
      if (ref && base!.endsWith("/tasks")) {
        const hit = resolveTaskIdRef(db, decodeURIComponent(ref), scope);
        if ("conflict" in hit) return json(hit.conflict, 409);
        path = `${base}/${encodeURIComponent(hit.id)}${rest}`;
      }
      if (method !== "POST" && method !== "PATCH" && method !== "PUT") return path;
      const body = await readJSON(req);
      if (body && typeof body === "object") {
        const fields = body as Record<string, unknown>;
        for (const name of CARD_REF_FIELDS) {
          const value = fields[name];
          if (typeof value !== "string" || !value.trim()) continue;
          const hit = resolveTaskIdRef(db, value.trim(), scope);
          if ("conflict" in hit) return json(hit.conflict, 409);
          fields[name] = hit.id;
        }
      }
      resolvedBodies.set(req, body);
      return path;
    },
  };
}
