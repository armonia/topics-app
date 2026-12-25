/**
 * `GET /api/machine/heat`: the one reading of how hot the server's computer is
 * and what Topics is doing about it (`shared/machine-heat.ts`).
 *
 * `POST /api/machine/heat/resume { sessionKey }`: «Resume now». A person's
 * control: an agent that could lift its own wait would make the ladder useless.
 *
 * Guests never get here: the path is not in `isGuestAllowedPath`'s allowlist.
 */
import { isPersonByInterface, personOnlyBody } from "../lib/person-signature";
import { sharedMachineHeat } from "../services/machine-heat";
import { machineNoun, sharedTurnCeiling } from "../services/turn-ceiling";
import { CALM_HEAT } from "../../shared/machine-heat";
import type { AppContext, RouteHandler } from "../types";

export function createMachineHeatRouter(ctx: Pick<AppContext, "json" | "db">): RouteHandler {
  const { json } = ctx;
  return async function machineHeatRouter(req, _url, pathname, method) {
    if (pathname === "/api/machine/heat" && method === "GET") {
      const snapshot = sharedMachineHeat()?.snapshot() ?? { ...CALM_HEAT, machine: machineNoun() };
      return json({ ...snapshot, waiting: sharedTurnCeiling()?.queued() ?? [] });
    }
    if (pathname === "/api/machine/heat/resume" && method === "POST") {
      // One click and nothing more, but never an agent's.
      if (!isPersonByInterface(req, ctx.db)) return json(personOnlyBody("resuming work held for load"), 403);
      const body = await req.json().catch(() => null) as { sessionKey?: unknown } | null;
      const sessionKey = typeof body?.sessionKey === "string" ? body.sessionKey : "";
      if (!sessionKey) return json({ error: "sessionKey required" }, 400);
      sharedTurnCeiling()?.release(sessionKey);
      await sharedMachineHeat()?.resumeSession(sessionKey);
      return json({ ok: true });
    }
    return null;
  };
}
