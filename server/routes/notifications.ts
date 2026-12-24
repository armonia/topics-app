import type { AppContext, RouteHandler } from "../types";
import { listNotifications, unseenSnapshot } from "../db/notification-log";
import { recordHistoryRow } from "../attention/store";
import { parseNotificationInput } from "../../shared/notification-log";
import { sendNotice } from "../push-service";
import { createAttentionRouter } from "./attention";
import { createNoticePreferencesRouter } from "./notice-preferences";

/**
 * THE NOTIFICATION HISTORY: reading it, writing to it.
 *
 *   GET  /api/notifications       → the latest rows + how many are unseen
 *   POST /api/notifications       → records a notification row
 *
 * The seen has one door, `POST /api/attention/seen` (`./attention.ts`), mounted
 * here next to the history it marks. The old doors that aliased it
 * (`POST /api/notifications/seen`, `POST /api/topics/:id/read`) are gone with
 * the client that called them (notifications-redesign, tasks.md 6.2).
 *
 * The rows of the attention subjects are written by the attention store, not
 * by this POST; it stays the log's public door (a failed write is silent, and
 * the answer only says whether the row was new). A new row reaches every open
 * window on `attention:history`, written by no transition as it is.
 */
export function createNotificationsRouter(ctx: AppContext): RouteHandler {
  const { json, readJSON } = ctx;
  const attentionRouter = createAttentionRouter(ctx);
  const noticePreferencesRouter = createNoticePreferencesRouter(ctx);

  return async function notificationsRouter(req: Request, url: URL, pathname: string, method: string): Promise<Response | null> {
    const attention = await attentionRouter(req, url, pathname, method);
    if (attention) return attention;
    const preferences = await noticePreferencesRouter(req, url, pathname, method);
    if (preferences) return preferences;
    if (method === "GET" && pathname === "/api/notifications") {
      const limit = parseInt(url.searchParams.get("limit") || "0") || undefined;
      const before = url.searchParams.get("before") || undefined;
      return json({ rows: listNotifications({ limit, before }), ...unseenSnapshot() });
    }

    if (method === "POST" && pathname === "/api/notifications") {
      const body = await readJSON(req);
      const input = parseNotificationInput(body);
      if (!input) return json({ error: "Invalid notification" }, 400);
      // A push reaches every device, so only the owner (loopback counts as owner) may ask for one.
      const wantsPush = (body as { push?: unknown } | null)?.push === true;
      if (wantsPush) {
        const who = ctx.requestIdentity?.(req) ?? null;
        if (!who || who.role !== "owner") return json({ error: "owner required", code: "owner_required" }, 403);
      }
      const row = recordHistoryRow(input);
      // `push: true` also reaches the devices: the door for alarms that must find a person (dead man's switch).
      if (row && wantsPush) {
        sendNotice("broken", { title: input.title ?? "", body: input.body ?? "", tag: input.dedupeKey ?? undefined, url: "/" }).catch((err) => console.warn("[notifications] push failed:", err?.message || err));
      }
      return json({ ok: true, recorded: !!row, row, ...unseenSnapshot() });
    }

    return null;
  };
}
