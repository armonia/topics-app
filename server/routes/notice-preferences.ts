import { NOTICE_SOUNDS, NOTICE_TYPES, isNoticeType } from "../../shared/notice-routing";
import { isPersonByInterface, isPersonForOwnSetting, personOnlyBody } from "../lib/person-signature";
import { noticePersonOf, patchNoticePreference, readNoticePreference, writeNoticePreference } from "../notices/preferences";
import { createNoticeTester } from "../notices/test-notice";
import { sendNotice } from "../push-service";
import type { AppContext, RouteHandler } from "../types";

/**
 * WHERE THE NOTICES GO, for whoever asks:
 *
 *   GET  /api/notifications/preferences              → the five types, and the sounds to pick from
 *   PUT  /api/notifications/preferences/:type        → changes the fields given, leaves the others
 *   POST /api/notifications/test {type}              → a real notice, with the outcome per channel
 *   POST /api/notifications/test/:id/answer          → the window that drew it says how it went
 *
 * The person is always the request's own identity: no route takes one from the
 * path or the body, so nobody reaches the preferences of somebody else.
 *
 * Changing them is the person's: an agent that turned them off would do it unseen.
 * The test only refuses an agent: it plays a fixed text a few times a minute at
 * most, which is not worth a Touch ID, and its answer is sent by the window alone.
 */
export function createNoticePreferencesRouter(ctx: AppContext): RouteHandler {
  const { json, readJSON } = ctx;
  let tester: ReturnType<typeof createNoticeTester> | null = null;
  const testerOf = () => (tester ??= createNoticeTester({ db: ctx.db, sendToPerson: ctx.sendToPerson, sendNotice }));

  return async function noticePreferencesRouter(req, _url, pathname, method) {
    const change = pathname.match(/^\/api\/notifications\/preferences\/([^/]+)$/);
    const answer = pathname.match(/^\/api\/notifications\/test\/([^/]+)\/answer$/);
    const isList = method === "GET" && pathname === "/api/notifications/preferences";
    const isTest = method === "POST" && pathname === "/api/notifications/test";
    if (!isList && !isTest && !(change && method === "PUT") && !(answer && method === "POST")) return null;

    const identity = ctx.requestIdentity?.(req) ?? null;
    const personId = noticePersonOf(ctx.db, identity?.deviceId, identity?.role);
    const view = (type: (typeof NOTICE_TYPES)[number]) => ({ type, ...readNoticePreference(ctx.db, personId, type) });

    if (isList) return json({ types: NOTICE_TYPES.map(view), sounds: Object.keys(NOTICE_SOUNDS) });

    if (change ? !(await isPersonForOwnSetting(req, ctx.db)) : !isPersonByInterface(req, ctx.db)) {
      return json(personOnlyBody(change ? "choosing where the person's notices go" : "testing the person's notices"), 403);
    }
    const body = await readJSON(req);
    if (change) {
      const type = change[1];
      if (!isNoticeType(type)) return json({ error: "unknown notice type" }, 404);
      const next = patchNoticePreference(readNoticePreference(ctx.db, personId, type), body);
      if ("error" in next) return json(next, 400);
      writeNoticePreference(ctx.db, personId, type, next);
      return json(view(type));
    }
    if (answer) {
      const ok = testerOf().answer(personId, answer[1], body?.banner, body?.sound);
      return ok ? json({ ok: true }) : json({ error: "no test waits for this answer" }, 404);
    }
    if (!isNoticeType(body?.type)) return json({ error: "type must be a notice type" }, 400);
    const result = await testerOf().send(personId, body.type);
    if ("retryAfterMs" in result) return json({ error: "too many tests", code: "rate_limited", ...result }, 429);
    return json({ type: body.type, channels: result });
  };
}
