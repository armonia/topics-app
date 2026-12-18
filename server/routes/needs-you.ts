import type { AppContext, RouteHandler } from "../types";
import type { NeedsYouRow } from "../../shared/needs-you";

/**
 * `GET /api/needs-you`: the one list of what waits for a person, on every board
 * (`collectNeedsYou`). An array of rows, never an automation row. Read-only.
 */
export function createNeedsYouRouter(ctx: Pick<AppContext, "json">, deps: { list: () => NeedsYouRow[] }): RouteHandler {
  return async function needsYouRouter(_req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    if (method === "GET" && pathname === "/api/needs-you") return ctx.json(deps.list());
    return null;
  };
}
