import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import type { AppContext, RouteHandler } from "../types";
import type { DiskMapPeers } from "../services/disk-map-peers";
import type { DiskMapService } from "../services/disk-map-service";
import { isQuietHours, type DiskSpaceService } from "../services/disk-space-service";

const REFUSED = { unknown: 404, "shown-only": 409, busy: 409, "no-quiet-hours": 409, "not-saved": 500 } as const;

/**
 * What takes disk space, how much is free, "measure now", "stop", "free now" and the choice of each entry.
 *
 * Turning an entry on and "free now" are the person's, by signature: they remove files, and the interface mark is
 * a header anyone can write.
 * So are the quiet hours an entry waits for: fewer of them remove more.
 * Turning one off, reading, measuring and stopping a measure remove nothing and stay open.
 *
 * The map has routes of its own, so that `/api/disk-space` stays the answer the Rust server gives too:
 * `GET /api/disk-space/machines` is the map of this machine (`disk-map-service.ts`) and the last one each node
 * sent, `POST .../map/measure` and `.../map/stop` start and stop a round, and `GET /api/disk-space/map` is this
 * machine's alone, what a node answers to its primary.
 */
export function createDiskSpaceRouter(ctx: Pick<AppContext, "db" | "json" | "readJSON">, space: DiskSpaceService, disks?: { map: DiskMapService; peers: Pick<DiskMapPeers, "list"> }): RouteHandler {
  const machines = async () => ({ map: await disks!.map.state(), peers: disks!.peers.list() });
  return async function diskSpaceRouter(req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    if (method === "GET" && pathname === "/api/disk-space") return ctx.json(space.state());
    if (disks && method === "GET" && pathname === "/api/disk-space/machines") return ctx.json(await machines());
    if (disks && method === "GET" && pathname === "/api/disk-space/map") return ctx.json(await disks.map.state());
    if (disks && method === "POST" && pathname === "/api/disk-space/map/measure") {
      // Minutes of work: the answer says it started, `measuring` says when it is over.
      void disks.map.measure().catch((e) => console.warn("[disk-map] round failed:", e instanceof Error ? e.message : e));
      return ctx.json(await machines(), 202);
    }
    if (disks && method === "POST" && pathname === "/api/disk-space/map/stop") {
      disks.map.stop();
      return ctx.json(await machines());
    }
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
      const body = (await ctx.readJSON(req)) as { auto?: unknown; quietHours?: unknown } | null;
      if (body && "quietHours" in body) {
        if (!isQuietHours(body.quietHours) || "auto" in body) return ctx.json({ error: "quietHours must be a whole number from 1 to 720, alone" }, 400);
        if (!(await isVerifiedPerson(req, ctx.db))) return ctx.json(personOnlyBody("choosing when disk space is freed"), 403);
        const answer = space.setQuietHours(target[1]!, body.quietHours);
        return answer === "saved" ? ctx.json(space.state()) : ctx.json({ error: answer }, REFUSED[answer]);
      }
      if (typeof body?.auto !== "boolean") return ctx.json({ error: "auto must be true or false" }, 400);
      if (body.auto && !(await isVerifiedPerson(req, ctx.db))) return ctx.json(personOnlyBody("letting disk space be freed every day"), 403);
      const answer = space.setAuto(target[1]!, body.auto);
      return answer === "saved" ? ctx.json(space.state()) : ctx.json({ error: answer }, REFUSED[answer]);
    }
    return null;
  };
}
