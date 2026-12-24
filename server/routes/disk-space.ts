import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import type { AppContext, RouteHandler } from "../types";
import type { DiskSpaceService } from "../services/disk-space-service";

const REFUSED = { unknown: 404, "shown-only": 409, busy: 409, "not-saved": 500 } as const;

/**
 * What takes disk space, how much is free, "measure now", "free now" and the choice of each entry.
 *
 * Turning an entry on and "free now" are the person's, by signature: they remove files, and the interface mark is
 * a header anyone can write.
 * Turning one off, reading and measuring remove nothing and stay open.
 */
export function createDiskSpaceRouter(ctx: Pick<AppContext, "db" | "json" | "readJSON">, space: DiskSpaceService): RouteHandler {
  return async function diskSpaceRouter(req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    if (method === "GET" && pathname === "/api/disk-space") return ctx.json(space.state());
    if (method === "POST" && pathname === "/api/disk-space/measure") {
      // Minutes of work: the answer says it started, `measuring` says when it is over.
      void space.measureAll().catch((e) => console.warn("[disk-space] round failed:", e instanceof Error ? e.message : e));
      return ctx.json(space.state(), 202);
    }
    const target = /^\/api\/disk-space\/entries\/([a-z-]+)(\/clear)?$/.exec(pathname);
    if (!target) return null;
    if (method === "POST" && target[2]) {
      if (!(await isVerifiedPerson(req, ctx.db))) return ctx.json(personOnlyBody("freeing disk space"), 403);
      const answer = space.clearNow(target[1]!);
      return answer === "started" ? ctx.json(space.state(), 202) : ctx.json({ error: answer }, REFUSED[answer]);
    }
    if (method === "PUT" && !target[2]) {
      const body = (await ctx.readJSON(req)) as { auto?: unknown } | null;
      if (typeof body?.auto !== "boolean") return ctx.json({ error: "auto must be true or false" }, 400);
      if (body.auto && !(await isVerifiedPerson(req, ctx.db))) return ctx.json(personOnlyBody("letting disk space be freed every day"), 403);
      const answer = space.setAuto(target[1]!, body.auto);
      return answer === "saved" ? ctx.json(space.state()) : ctx.json({ error: answer }, REFUSED[answer]);
    }
    return null;
  };
}
