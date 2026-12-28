/**
 * `GET /api/machine/heat`: the one reading of how hot the server's computer is
 * and what Topics is doing about it (`shared/machine-heat.ts`).
 *
 * `POST /api/machine/heat/resume { sessionKey }`: «Resume now». A person's
 * control (`{ all: true }`: everything that is held): an agent that could lift its own wait would make the ladder useless.
 *
 * `POST /api/machine/heat/choice { choice: "pause" | "leave" }`: the owner's
 * answer when the remedies were not enough, from the app. Channels offer no
 * choice: they speak with the agents' credential, which this route refuses.
 *
 * Guests never get here: the path is not in `isGuestAllowedPath`'s allowlist.
 */
import { isPersonByInterface, personOnlyBody } from "../lib/person-signature";
import { resolveOwnerNames } from "../services/app-settings";
import { sharedMachineHeat } from "../services/machine-heat";
import { machineNoun, sharedTurnCeiling } from "../services/turn-ceiling";
import { CALM_HEAT } from "../../shared/machine-heat";
import { heatSignal, trHeatIt } from "../../shared/machine-heat-words";
import type { AppContext, RouteHandler } from "../types";

export function createMachineHeatRouter(ctx: Pick<AppContext, "json" | "db">): RouteHandler {
  const { json } = ctx;
  return async function machineHeatRouter(req, _url, pathname, method) {
    if (pathname === "/api/machine/heat" && method === "GET") {
      const snapshot = sharedMachineHeat()?.snapshot() ?? { ...CALM_HEAT, machine: machineNoun() };
      return json({
        ...snapshot,
        waiting: sharedTurnCeiling()?.queued() ?? [],
        // The line of the top-bar menu, which has no catalogue of its own.
        signal: snapshot.level > 0 ? heatSignal(snapshot, Date.now(), trHeatIt) : null,
        ownerName: resolveOwnerNames()[0] ?? null,
      });
    }
    if (pathname === "/api/machine/heat/choice" && method === "POST") {
      if (!isPersonByInterface(req, ctx.db)) return json(personOnlyBody("choosing what to pause for load"), 403);
      const body = await req.json().catch(() => null) as { choice?: unknown } | null;
      const choice = body?.choice;
      if (choice !== "pause" && choice !== "leave") return json({ error: "choice must be pause or leave" }, 400);
      return json({ ok: (await sharedMachineHeat()?.choose(choice)) ?? false });
    }
    if (pathname === "/api/machine/heat/resume" && method === "POST") {
      // One click and nothing more, but never an agent's.
      if (!isPersonByInterface(req, ctx.db)) return json(personOnlyBody("resuming work held for load"), 403);
      const body = await req.json().catch(() => null) as { sessionKey?: unknown; all?: unknown } | null;
      if (body?.all === true) {
        const ceiling = sharedTurnCeiling();
        for (const waiting of ceiling?.queued() ?? []) ceiling?.release(waiting);
        await sharedMachineHeat()?.resumeAll();
        return json({ ok: true });
      }
      const sessionKey = typeof body?.sessionKey === "string" ? body.sessionKey : "";
      if (!sessionKey) return json({ error: "sessionKey required" }, 400);
      sharedTurnCeiling()?.release(sessionKey);
      await sharedMachineHeat()?.resumeSession(sessionKey);
      return json({ ok: true });
    }
    return null;
  };
}
