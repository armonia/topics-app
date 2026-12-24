/**
 * `GET /api/connections` the registry with state and last check.
 * `POST /api/connections` add a row (commands only, never a secret).
 * `DELETE /api/connections/:id` remove a row.
 * `POST /api/connections/:id/renew` the «Rinnova» button: renew now.
 * Those three are reserved to the person, like the answer below.
 * `GET /api/connection-requests` the pending requests to the person (CONN-05).
 * `POST /api/connection-requests/:id/(approve|refuse)` the person's answer:
 * reserved to the person, an agent gets 403 with any header.
 * Card 3f468723.
 */
import { sendNotice } from "../push-service";
import type { AppContext, RouteHandler } from "../types";
import {
  defaultRunner,
  loadConnections,
  newConnection,
  processConnection,
  saveConnections,
  runConnectionsRound,
} from "../services/connections-registry";
import { CONNECTION_ROUND_MS, type ConnectionRow, type PublicConnection } from "../../shared/connections";
import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import {
  answerRequest,
  connectionAlertHandlers,
  pendingRequests,
  resolveByRecovery,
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

/** A row as the client reads it: no argv, only state. */
function publicRow(r: ConnectionRow): PublicConnection {
  const out: Partial<ConnectionRow> = { ...r };
  delete out.checkCommand;
  delete out.renewCommand;
  return out as PublicConnection;
}

/** The push to every device of the person, loaded on first use so the router stays light in tests. */
const pushToPerson = (p: RequestPush) => sendNotice("decide", p);

export function createConnectionsRouter(ctx: AppContext, opts: ConnectionsRouterOptions = {}): RouteHandler {
  const { json } = ctx;
  const run = opts.run ?? defaultRunner;

  if (process.env.TOPICS_QUIET !== "1" && process.env.NODE_ENV !== "test") {
    let running = false;
    const tick = () => {
      // A round can outlast its interval (60 s per command): never two at once.
      if (running) return;
      running = true;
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
      }).catch((e) => console.warn("[connections] giro fallito", e)).finally(() => { running = false; });
    };
    setInterval(tick, CONNECTION_ROUND_MS).unref?.();
    // First round shortly after boot, not a whole interval later.
    setTimeout(tick, 30_000).unref?.();
  }

  return async function connectionsRouter(req, _url, pathname, method): Promise<Response | null> {
    if (pathname === "/api/connection-requests" && method === "GET") {
      return json({ requests: pendingRequests(opts.requestsFile) });
    }
    const answer = pathname.match(/^\/api\/connection-requests\/([^/]+)\/(approve|refuse)$/);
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
      // The commands stay on the server: the list shows state, never what runs.
      return json({ connections: loadConnections(opts.connectionsFile).map(publicRow) });
    }
    if (pathname === "/api/connections" && method === "POST") {
      // Both commands are later run by the server: only the person writes them. Asked before the body is read.
      if (!(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("adding a connection"), 403);
      const row = newConnection(await req.json().catch(() => null));
      if (!row) return json({ ok: false, error: "expected name, checkCommand and renewCommand" }, 400);
      saveConnections([...loadConnections(opts.connectionsFile), row], opts.connectionsFile);
      return json({ connection: publicRow(row) }, 201);
    }
    const m = pathname.match(/^\/api\/connections\/([^/]+)(\/renew)?$/);
    if (!m) return null;
    // Renewing runs a command and removing drops a check: both are the person's.
    if (method === (m[2] ? "POST" : "DELETE") && !(await isVerifiedPerson(req, ctx.db))) {
      return json(personOnlyBody(m[2] ? "renewing a connection" : "removing a connection"), 403);
    }
    const rows = loadConnections(opts.connectionsFile);
    const idx = rows.findIndex((r) => r.id === m[1]);
    if (idx < 0) return json({ ok: false, error: "not found" }, 404);
    if (m[2] && method === "POST") {
      const next = await processConnection(rows[idx], run, Date.now(), { forceRenew: true });
      // Re-read: a round may have written in the meantime.
      const fresh = loadConnections(opts.connectionsFile).map((r) => (r.id === next.id ? next : r));
      saveConnections(fresh, opts.connectionsFile);
      // A renewal that restored the access closes its request: no one has to answer it.
      if (next.status === "valid" || next.status === "expiring") resolveByRecovery(next.id, { file: opts.requestsFile });
      return json({ connection: publicRow(next) });
    }
    if (!m[2] && method === "DELETE") {
      saveConnections(rows.filter((r) => r.id !== m[1]), opts.connectionsFile);
      return json({ ok: true });
    }
    return null;
  };
}
