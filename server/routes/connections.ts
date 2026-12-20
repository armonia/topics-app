/**
 * `GET /api/connections` the registry with state and last check.
 * `POST /api/connections` add a row (commands only, never a secret).
 * `DELETE /api/connections/:id` remove a row.
 * `POST /api/connections/:id/renew` the «Rinnova» button: renew now.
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

export function createConnectionsRouter(ctx: AppContext): RouteHandler {
  const { json } = ctx;

  if (process.env.TOPICS_QUIET !== "1" && process.env.NODE_ENV !== "test") {
    const tick = () => {
      void runConnectionsRound({
        run: defaultRunner,
        onNeedsPerson: (r) => console.warn(`[connections] ${r.name}: serve la persona`),
        onRecovered: (r) => console.info(`[connections] ${r.name}: recuperata`),
      }).catch((e) => console.warn("[connections] giro fallito", e));
    };
    setInterval(tick, CONNECTION_ROUND_MS).unref?.();
  }

  return async function connectionsRouter(req, _url, pathname, method): Promise<Response | null> {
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
