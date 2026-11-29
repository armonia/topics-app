/**
 * THE SCREENS' SIDE OF THE WAITS FOR A MAIL (rule P6).
 *
 * GET /api/mail-waits[?owner_kind=card|chat&owner_id=...] lists the open waits and the lately expired ones, each with
 * the health of its mailbox. DELETE /api/mail-waits/:id withdraws one; a card parked on it goes back to the queue (the
 * agent routes in `routes/tasks.ts` do the same from a session). Anything else is not ours: null.
 */
import type { MailWaits } from "./service";

export interface ScreenRouteContext {
  req: Request;
  method: string;
  pathname: string;
  waits: MailWaits | null;
  json: (data: unknown, status?: number) => Response;
  matchRoute: (pathname: string, pattern: string) => Record<string, string> | null;
  broadcastToAll: (message: { type: "mail-wait:changed"; waitId: string }) => void;
}

export function mailWaitScreenRoutes(c: ScreenRouteContext): Response | null {
  const { waits, json } = c;
  if (c.method === "GET" && c.pathname === "/api/mail-waits") {
    if (!waits) return json({ waits: [] });
    const params = new URL(c.req.url).searchParams;
    const kind = params.get("owner_kind");
    const id = params.get("owner_id");
    if (kind === null && id === null) return json({ waits: waits.view() });
    if ((kind !== "card" && kind !== "chat") || !id) return json({ error: "owner_kind (card|chat) and owner_id go together", code: "invalid_input" }, 400);
    return json({ waits: waits.view({ kind, id }) });
  }
  const one = c.matchRoute(c.pathname, "/api/mail-waits/:waitId");
  if (one && c.method === "DELETE") {
    if (!waits) return json({ error: "the mail waits are not running", code: "unavailable" }, 503);
    const wait = waits.get(one.waitId!);
    if (!wait) return json({ error: "wait not found", code: "not_found" }, 404);
    const cancelled = waits.cancel(wait.id);
    if (cancelled) c.broadcastToAll({ type: "mail-wait:changed", waitId: wait.id });
    return json({ waitId: wait.id, cancelled });
  }
  return null;
}
