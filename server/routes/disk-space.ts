import type { AppContext, RouteHandler } from "../types";
import type { DiskSpaceService } from "../services/disk-space-service";

/** What takes disk space, how much is free, and "measure now". */
export function createDiskSpaceRouter(ctx: Pick<AppContext, "json">, space: DiskSpaceService): RouteHandler {
  return async function diskSpaceRouter(_req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    if (method === "GET" && pathname === "/api/disk-space") return ctx.json(space.state());
    if (method === "POST" && pathname === "/api/disk-space/measure") {
      // Minutes of work: the answer says it started, `measuring` says when it is over.
      void space.measureAll().catch((e) => console.warn("[disk-space] round failed:", e instanceof Error ? e.message : e));
      return ctx.json(space.state(), 202);
    }
    return null;
  };
}
