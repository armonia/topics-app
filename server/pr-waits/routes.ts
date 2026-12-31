/**
 * THE ROUTES OF THE PULL REQUEST WAITS, the chat's own (`/api/sessions/:sessionKey/pr-waits[/:waitId]`, the session
 * proven by the caller). Anything else is not ours: null.
 */
import { PrWaitRefused, type PrWaits } from "./service";

export interface PrWaitRouteContext {
  method: string;
  pathname: string;
  waits: PrWaits | null;
  json: (data: unknown, status?: number) => Response;
  fail: (e: unknown) => Response;
  matchRoute: (pathname: string, pattern: string) => Record<string, string> | null;
  /** The session the caller proves to be, or the refusal. */
  provenSession: (sessionKey: string) => unknown;
  readBody: () => Promise<unknown>;
}

export async function prWaitRoutes(c: PrWaitRouteContext): Promise<Response | null> {
  const { waits, json, method, pathname } = c;
  // POST declares "I resume when this pull request reaches this event"; DELETE takes that back.
  const declare = method === "POST" ? c.matchRoute(pathname, "/api/sessions/:sessionKey/pr-waits") : null;
  const own = method === "DELETE" ? c.matchRoute(pathname, "/api/sessions/:sessionKey/pr-waits/:waitId") : null;
  const route = declare ?? own;
  if (!route) return null;
  const sessionKey = decodeURIComponent(route.sessionKey!);
  const proven = c.provenSession(sessionKey);
  if (proven instanceof Response) return proven;
  if (!waits) return json({ error: "the pull request waits are not running", code: "unavailable" }, 503);
  if (own) {
    // A wait is withdrawn by its own chat.
    if (waits.get(own.waitId!)?.sessionKey !== sessionKey) return json({ error: "wait not found", code: "not_found" }, 404);
    return json({ waitId: own.waitId, cancelled: waits.cancel(own.waitId!) });
  }
  const body = (await c.readBody()) as Record<string, unknown> | null;
  const expiresAt = typeof body?.expires_at === "string" && body.expires_at ? body.expires_at : typeof body?.expires_in_minutes === "number" ? new Date(Date.now() + body.expires_in_minutes * 60_000).toISOString() : "";
  try {
    const wait = waits.create({ sessionKey, repo: String(body?.repo ?? ""), prNumber: Number(body?.number), until: String(body?.until ?? ""), expiresAt });
    return json({ waitId: wait.id, status: "open", expiresAt: wait.expiresAt });
  } catch (e) {
    if (e instanceof PrWaitRefused) return json({ error: e.message, code: "wait_refused" }, 400);
    return c.fail(e);
  }
}
