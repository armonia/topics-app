import type { AppContext, RouteHandler } from "../types";
import type { DigestService } from "../digest/service";

/**
 * The decision digest (`server/digest/`):
 *  - `GET /api/digest/preview`: the text it would send now, and its items. Sends nothing.
 *  - `POST /api/digest/reply` `{ text }`: a reply applied against the last digest sent.
 *  - `POST /api/digest/send`: send one now through the delivery adapter, hours and quiet hours aside.
 */
export function createDigestRouter(ctx: Pick<AppContext, "json" | "readJSON">, deps: { digest: DigestService }): RouteHandler {
  return async function digestRouter(req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    if (!pathname.startsWith("/api/digest/")) return null;
    const { digest } = deps;
    if (method === "GET" && pathname === "/api/digest/preview") return ctx.json(digest.preview());
    if (method === "POST" && pathname === "/api/digest/reply") {
      const body = (await ctx.readJSON(req)) as { text?: unknown } | null;
      if (typeof body?.text !== "string" || !body.text.trim()) return ctx.json({ ok: false, applied: [], errors: ["text is required"] }, 400);
      return ctx.json(await digest.reply(body.text));
    }
    if (method === "POST" && pathname === "/api/digest/send") return ctx.json(await digest.sendNow());
    return null;
  };
}
