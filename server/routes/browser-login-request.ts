import { recordHistoryRow } from "../attention/store";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { loginNoticeInput } from "../mcp/login-notice";

/**
 * How long a detached login is remembered without a `login-done`. The agent's
 * wait is capped at 30 minutes (`LOGIN_CAP_MS` in browser-pane-tools.ts) and
 * sends `login-done` when it ends; the extra minute only covers an agent that
 * died mid-wait, so a stale entry cannot block a later detached login forever.
 */
export const DETACHED_LOGIN_TTL_MS = 31 * 60_000;

/**
 * Topics that already have a login popped out into its own window, with every
 * login tab announced for it since. A repeated `request_login` for the same
 * topic (an agent calling it again, card 92de2897: 7 windows in 3 calls) is
 * announced NOT detached, so it raises the window already open instead of
 * opening another; its login tab joins the entry, so the wait that ends on
 * THAT tab still brings the window back.
 */
type DetachedLogin = { contextIds: Set<string>; at: number };
const detachedLogins = new Map<string, DetachedLogin>();

/** Test hook: forget every detached login. @knipignore */
export function resetDetachedLogins(): void {
  detachedLogins.clear();
}

function liveDetached(topicId: string, now: number): DetachedLogin | undefined {
  const entry = detachedLogins.get(topicId);
  if (entry && now - entry.at > DETACHED_LOGIN_TTL_MS) {
    detachedLogins.delete(topicId);
    return undefined;
  }
  return entry;
}

type LoginDeps = {
  broadcastToAll: (message: OutboundMessage) => void;
  getTopicBySessionKey: (key: string) => { id: string } | null | undefined;
  now?: () => number;
};

function resolveTopicId(deps: LoginDeps, args: { topicId?: string; sessionKey?: string }): string | undefined {
  return args.topicId ?? (args.sessionKey ? deps.getTopicBySessionKey(decodeURIComponent(args.sessionKey))?.id : undefined);
}

/**
 * A login wall: the person has to type credentials the agent never handles, so
 * the focus also asks the window to take the screen (raised, optionally
 * detached) and records a notice that links to the topic.
 */
export function announceLoginRequest(
  deps: LoginDeps,
  args: { contextId: string; url: string; detached: boolean; topicId?: string; sessionKey?: string },
): void {
  const { contextId, url } = args;
  const now = deps.now?.() ?? Date.now();
  const topicId = resolveTopicId(deps, args);
  // One detached window per topic: a second request raises the first one.
  const open = topicId ? liveDetached(topicId, now) : undefined;
  if (open) {
    open.contextIds.add(contextId);
    open.at = now;
  }
  const detached = args.detached && !open;
  if (detached && topicId) detachedLogins.set(topicId, { contextIds: new Set([contextId]), at: now });
  deps.broadcastToAll({ type: "browser:login-request", contextId, url, detached, ...(topicId ? { topicId } : {}) });
  recordHistoryRow(loginNoticeInput({ contextId, url, topicId }));
}

/**
 * The wait on a login ended (the page left the login, or the 30 minutes ran
 * out). If that login had popped its topic out, the window holding it is told
 * to bring the topic back to the main window, and the topic may detach again
 * on its next login. A login that never detached announces nothing.
 */
export function announceLoginDone(
  deps: LoginDeps,
  args: { contextId: string; reason: "logged_in" | "timeout"; topicId?: string; sessionKey?: string },
): boolean {
  const now = deps.now?.() ?? Date.now();
  const topicId = resolveTopicId(deps, args);
  if (!topicId) return false;
  const entry = liveDetached(topicId, now);
  if (!entry || !entry.contextIds.has(args.contextId)) return false;
  detachedLogins.delete(topicId);
  deps.broadcastToAll({ type: "browser:login-done", contextId: args.contextId, topicId, reason: args.reason });
  return true;
}

type LoginDoneRouteDeps = Pick<LoginDeps, "broadcastToAll" | "getTopicBySessionKey"> & {
  matchRoute: (pathname: string, pattern: string) => Record<string, string> | null;
  readJSON: (req: Request) => Promise<unknown>;
  json: (data: unknown, status?: number) => Response;
  tokenOk: (req: Request) => boolean;
};

/**
 * POST /api/{topics/:id,sessions/:sessionKey}/browser/login-done
 *
 * request_login's wait ended (`reason`: the page left the login, or the 30
 * minutes ran out). A login that popped its topic out is brought back to the
 * main window (`browser:login-done`), and the topic may detach again on its
 * next login. Body: { contextId, reason }. Returns null when the path is not
 * this route, so the bridge router moves on. Lives here, not in
 * browser-bridge.ts, to keep that router under the check:bloat line limit.
 */
export async function routeLoginDone(
  req: Request,
  pathname: string,
  method: string,
  deps: LoginDoneRouteDeps,
): Promise<Response | null> {
  const byTopic = deps.matchRoute(pathname, "/api/topics/:id/browser/login-done");
  const bySession = deps.matchRoute(pathname, "/api/sessions/:sessionKey/browser/login-done");
  if ((!byTopic && !bySession) || method !== "POST") return null;
  if (!deps.tokenOk(req)) return deps.json({ error: "unauthorized" }, 401);
  const body = (await deps.readJSON(req)) as { contextId?: unknown; reason?: unknown } | null;
  if (typeof body?.contextId !== "string" || !body.contextId) return deps.json({ error: "'contextId' (string) is required" }, 400);
  const reason = body.reason === "timeout" ? "timeout" : "logged_in";
  const reattach = announceLoginDone(deps, {
    contextId: body.contextId, reason, topicId: byTopic?.id, sessionKey: bySession?.sessionKey,
  });
  return deps.json({ ok: true, reattach });
}
