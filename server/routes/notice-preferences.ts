import { NOTICE_SOUND_IDS, NOTICE_TYPES, OWN_SOUND_ID, isNoticeType } from "../../shared/notice-routing";
import { isPersonByInterface, isPersonForOwnSetting, personOnlyBody } from "../lib/person-signature";
import { parseOwnSound, readOwnSoundName, readOwnSoundWav, writeOwnSound } from "../notices/own-sound";
import { noticePersonOf, patchNoticePreference, readNoticePreference, writeNoticePreference } from "../notices/preferences";
import { createNoticeTester } from "../notices/test-notice";
import { sendNotice } from "../push-service";
import type { AppContext, RouteHandler } from "../types";

/**
 * WHERE THE NOTICES GO, for whoever asks:
 *
 *   GET  /api/notifications/preferences              → the five types, the sounds to pick from, the name of the person's own
 *   PUT  /api/notifications/preferences/:type        → changes the fields given, leaves the others
 *   GET  /api/notifications/own-sound                → the person's own sound, a WAV
 *   PUT  /api/notifications/own-sound {type,name,wav} → keeps it and gives it to that type
 *   PUT  /api/notifications/preferences {types, patch} → the same change to several types, in one write
 *   PUT  /api/notifications/preferences {changes: {type: patch}} → a change per type, in one write
 *   POST /api/notifications/test {type, channel?}    → a real notice, with the outcome per channel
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
    const isMany = method === "PUT" && pathname === "/api/notifications/preferences";
    const isTest = method === "POST" && pathname === "/api/notifications/test";
    const isOwn = pathname === "/api/notifications/own-sound" && (method === "GET" || method === "PUT");
    if (!isList && !isMany && !isTest && !isOwn && !(change && method === "PUT") && !(answer && method === "POST")) return null;

    const identity = ctx.requestIdentity?.(req) ?? null;
    const personId = noticePersonOf(ctx.db, identity?.deviceId, identity?.role);
    const view = (type: (typeof NOTICE_TYPES)[number]) => ({ type, ...readNoticePreference(ctx.db, personId, type) });

    const list = () => json({ types: NOTICE_TYPES.map(view), sounds: NOTICE_SOUND_IDS, ownSound: readOwnSoundName(ctx.db, personId) });

    if (isList) return list();
    if (isOwn && method === "GET") {
      const wav = readOwnSoundWav(ctx.db, personId);
      if (!wav) return json({ error: "no sound of your own" }, 404);
      return new Response(wav, { headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    }

    const isChoice = isOwn || isMany || !!change;
    if (isChoice ? !(await isPersonForOwnSetting(req, ctx.db)) : !isPersonByInterface(req, ctx.db)) {
      return json(personOnlyBody(isChoice ? "choosing where the person's notices go" : "testing the person's notices"), 403);
    }
    const body = await readJSON(req);
    if (isOwn) {
      const type = body?.type;
      if (!isNoticeType(type)) return json({ error: "type must be a notice type" }, 400);
      const sound = parseOwnSound(body);
      if ("error" in sound) return json(sound, 400);
      const current = readNoticePreference(ctx.db, personId, type);
      ctx.db.transaction(() => {
        writeOwnSound(ctx.db, personId, sound);
        writeNoticePreference(ctx.db, personId, type, { ...current, sound: { ...current.sound, on: true, id: OWN_SOUND_ID } });
      })();
      return list();
    }
    if (isMany) {
      const changes = body?.changes;
      const wanted: Array<[unknown, unknown]> = changes && typeof changes === "object" && !Array.isArray(changes)
        ? Object.entries(changes)
        : Array.isArray(body?.types) ? body.types.map((type: unknown) => [type, body.patch]) : [];
      if (wanted.length === 0 || !wanted.every((w): w is [(typeof NOTICE_TYPES)[number], unknown] => isNoticeType(w[0]))) return json({ error: "types must be a list of notice types" }, 400);
      const next = wanted.map(([type, patch]) => ({ type, choice: patchNoticePreference(readNoticePreference(ctx.db, personId, type), patch, type) }));
      for (const { choice } of next) {
        if ("error" in choice) return json(choice, 400);
        if (choice.sound.id === OWN_SOUND_ID && readOwnSoundName(ctx.db, personId) === null) return json({ error: "no sound of your own" }, 400);
      }
      ctx.db.transaction(() => {
        for (const { type, choice } of next) if (!("error" in choice)) writeNoticePreference(ctx.db, personId, type, choice);
      })();
      return list();
    }
    if (change) {
      const type = change[1];
      if (!isNoticeType(type)) return json({ error: "unknown notice type" }, 404);
      const next = patchNoticePreference(readNoticePreference(ctx.db, personId, type), body, type);
      if ("error" in next) return json(next, 400);
      if (next.sound.id === OWN_SOUND_ID && readOwnSoundName(ctx.db, personId) === null) return json({ error: "no sound of your own" }, 400);
      writeNoticePreference(ctx.db, personId, type, next);
      return json(view(type));
    }
    if (answer) {
      const ok = testerOf().answer(personId, answer[1], body?.banner, body?.sound);
      return ok ? json({ ok: true }) : json({ error: "no test waits for this answer" }, 404);
    }
    if (!isNoticeType(body?.type)) return json({ error: "type must be a notice type" }, 400);
    const { channel } = body;
    if (channel !== undefined && channel !== "mac" && channel !== "phone") return json({ error: "channel must be mac or phone" }, 400);
    const result = await testerOf().send(personId, body.type, channel);
    if ("retryAfterMs" in result) return json({ error: "too many tests", code: "rate_limited", ...result }, 429);
    return json({ type: body.type, channels: result });
  };
}
