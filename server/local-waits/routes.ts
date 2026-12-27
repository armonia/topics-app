/**
 * THE ROUTES OF THE LOCAL WAITS. The agent's (`/api/sessions/:sessionKey/local-waits`, the session proven by the
 * caller) and the screens' (`GET /api/local-waits[?session_key=...]`, `DELETE /api/local-waits/:id`). Anything else
 * is not ours: null.
 */
import { LocalWaitRefused, type LocalWaits } from "./service";

export interface LocalWaitRouteContext {
  req: Request;
  method: string;
  pathname: string;
  waits: LocalWaits | null;
  json: (data: unknown, status?: number) => Response;
  matchRoute: (pathname: string, pattern: string) => Record<string, string> | null;
  /** The session the caller proves to be, or the refusal. */
  provenSession: (sessionKey: string) => unknown;
  readBody: () => Promise<unknown>;
}

const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown) => (typeof v === "number" ? v : undefined);

export async function localWaitRoutes(c: LocalWaitRouteContext): Promise<Response | null> {
  const { waits, json, method, pathname } = c;
  const down = () => json({ error: "the local waits are not running", code: "unavailable" }, 503);

  const declare = c.matchRoute(pathname, "/api/sessions/:sessionKey/local-waits");
  const own = c.matchRoute(pathname, "/api/sessions/:sessionKey/local-waits/:waitId");
  const agent = declare ?? own;
  if (agent) {
    const sessionKey = decodeURIComponent(agent.sessionKey!);
    const proven = c.provenSession(sessionKey);
    if (proven instanceof Response) return proven;
    if (!waits) return down();
    if (own && method === "DELETE") {
      // A wait is withdrawn by its own chat.
      if (waits.get(own.waitId!)?.sessionKey !== sessionKey) return json({ error: "wait not found", code: "not_found" }, 404);
      return json({ waitId: own.waitId, cancelled: waits.cancel(own.waitId!) });
    }
    if (!declare || method !== "POST") return null;
    const body = ((await c.readBody()) ?? {}) as Record<string, unknown>;
    try {
      const { wait, happened } = await waits.create({
        sessionKey, path: text(body.path), pid: num(body.pid), launchdLabel: text(body.launchd_label),
        contains: typeof body.contains === "string" ? body.contains : undefined, changed: body.changed === true,
        expiresAt: text(body.expires_at), expiresInMinutes: num(body.expires_in_minutes),
      });
      return json({ waitId: wait.id, status: wait.state, happened, expiresAt: wait.expiresAt });
    } catch (e) {
      if (e instanceof LocalWaitRefused) return json({ error: e.message, code: "wait_refused" }, 400);
      throw e;
    }
  }

  const view = (sessionKey?: string) => (waits?.open(sessionKey) ?? []).map((w) => ({
    id: w.id, sessionKey: w.sessionKey, kind: w.kind, target: w.target, contains: w.contains, onChange: w.onChange,
    since: w.createdAt, expiresAt: w.expiresAt, lastSeen: w.lastSeen,
  }));
  if (method === "GET" && pathname === "/api/local-waits") return json({ waits: view(new URL(c.req.url).searchParams.get("session_key") ?? undefined) });
  const one = c.matchRoute(pathname, "/api/local-waits/:waitId");
  if (one && method === "DELETE") {
    if (!waits) return down();
    if (!waits.get(one.waitId!)) return json({ error: "wait not found", code: "not_found" }, 404);
    return json({ waitId: one.waitId, cancelled: waits.cancel(one.waitId!) });
  }
  return null;
}
