/**
 * `GET /api/connections` the registry with state and last check.
 * `POST /api/connections` add a row (commands only, never a secret).
 * `DELETE /api/connections/:id` remove a row.
 * `POST /api/connections/:id/renew` the «Rinnova» button: renew now.
 * `GET /api/connection-requests` the pending requests to the person (CONN-05).
 * `POST /api/connection-requests/:id/(approve|other|refuse)` the person's answer:
 * reserved to the person, an agent gets 403 with any header.
 * Card 3f468723.
 */
import type { AppContext, RouteHandler } from "../types";
import {
  defaultRunner,
  loadConnections,
  newConnection,
  processConnection,
  saveConnections,
  runConnectionsRound,
} from "../services/connections-registry";
import { CONNECTION_ROUND_MS } from "../../shared/connections";
import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import {
  answerRequest,
  connectionAlertHandlers,
  pendingRequests,
  type ConnectionAnswer,
  type RequestPush,
} from "../services/connection-requests";
import type { CommandRunner } from "../services/connections-registry";

/** Injection points for tests; production uses the data dir files and the real runner. */
export interface ConnectionsRouterOptions {
  run?: CommandRunner;
  connectionsFile?: string;
  requestsFile?: string;
}

/** The push to every device of the person, loaded on first use so the router stays light in tests. */
const pushToPerson = (p: RequestPush) => import("../push-service").then(({ sendPushToAll }) => sendPushToAll(p));

export function createConnectionsRouter(ctx: AppContext, opts: ConnectionsRouterOptions = {}): RouteHandler {
  const { json } = ctx;
  const run = opts.run ?? defaultRunner;

  if (process.env.TOPICS_QUIET !== "1" && process.env.NODE_ENV !== "test") {
    const tick = () => {
      const alerts = connectionAlertHandlers({ sendPush: pushToPerson });
      void runConnectionsRound({
        run: defaultRunner,
        onNeedsPerson: (r) => {
          console.warn(`[connections] ${r.name}: needs the person`);
          alerts.onNeedsPerson(r);
        },
        onRecovered: (r) => {
          console.info(`[connections] ${r.name}: recovered`);
          alerts.onRecovered(r);
        },
      }).catch((e) => console.warn("[connections] giro fallito", e));
    };
    setInterval(tick, CONNECTION_ROUND_MS).unref?.();
  }

  return async function connectionsRouter(req, _url, pathname, method): Promise<Response | null> {
    if (pathname === "/api/connection-requests" && method === "GET") {
      return json({ requests: pendingRequests(opts.requestsFile) });
    }
    const answer = pathname.match(/^\/api\/connection-requests\/([^/]+)\/(approve|other|refuse)$/);
    if (answer && method === "POST") {
      // The agent that depends on the access must not answer for the person (CONN-05).
      if (!(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("answering a connection request"), 403);
      const outcome = await answerRequest(decodeURIComponent(answer[1]), answer[2] as ConnectionAnswer, {
        run,
        file: opts.requestsFile,
        connectionsFile: opts.connectionsFile,
      });
      if (!outcome.ok) return json({ ok: false, error: outcome.error }, outcome.status);
      return json({ ok: true, request: outcome.request, connection: outcome.connection });
    }
    if (pathname === "/api/connections" && method === "GET") {
      return json({ connections: loadConnections() });
    }
    if (pathname === "/api/connections" && method === "POST") {
      const row = newConnection(await req.json().catch(() => null));
      if (!row) return json({ ok: false, error: "expected name, checkCommand and renewCommand" }, 400);
      saveConnections([...loadConnections(), row]);
      return json({ connection: row }, 201);
    }
    const m = pathname.match(/^\/api\/connections\/([^/]+)(\/renew)?$/);
    if (!m) return null;
    const rows = loadConnections();
    const idx = rows.findIndex((r) => r.id === m[1]);
    if (idx < 0) return json({ ok: false, error: "not found" }, 404);
    if (m[2] && method === "POST") {
      const next = await processConnection(rows[idx], defaultRunner, Date.now(), { forceRenew: true });
      // Re-read: a round may have written in the meantime.
      const fresh = loadConnections().map((r) => (r.id === next.id ? next : r));
      saveConnections(fresh);
      return json({ connection: next });
    }
    if (!m[2] && method === "DELETE") {
      saveConnections(rows.filter((r) => r.id !== m[1]));
      return json({ ok: true });
    }
    return null;
  };
}
