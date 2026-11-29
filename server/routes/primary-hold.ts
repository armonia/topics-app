/**
 * The boot wait of a returning primary, for the interface (track T9):
 *
 *   GET  /api/machines/primary-hold          is it waiting, which nodes confirmed, which are missing
 *   POST /api/machines/primary-hold/release  "write anyway": the same as `bun run primary release`
 *
 * The release is an administration act on this server, so it is taken only
 * from this computer, as the approval of a machine pairing is: a local
 * transport (never the tunnel, whatever cookie it carries) and not a guest.
 * The front door lets it through during the wait (`bootHoldRefusal`).
 */
import type { AppContext } from "../types";
import { PRIMARY_HOLD_PATH, PRIMARY_HOLD_RELEASE_PATH } from "../../shared/primary-hold";
import { bootHoldStatus, releaseBootHoldByHand } from "../lib/primary-boot-hold";
import { isLocalTransport } from "../lib/tunnel";
import { isLoopbackAddress } from "../lib/auth-gate";

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export function handlePrimaryHold(
  req: Request,
  pathname: string,
  method: string,
  ctx: Pick<AppContext, "requestIp" | "requestIdentity">,
): Response | null {
  if (method === "GET" && pathname === PRIMARY_HOLD_PATH) return answer(bootHoldStatus());
  if (method !== "POST" || pathname !== PRIMARY_HOLD_RELEASE_PATH) return null;
  const local = isLocalTransport(req, ctx.requestIp?.(req) ?? null, isLoopbackAddress);
  if (!local || ctx.requestIdentity?.(req)?.role === "guest") {
    return answer({ code: "local_session_required", error: "the wait for the nodes is ended only from this computer" }, 403);
  }
  if (!releaseBootHoldByHand()) return answer({ code: "not_waiting", error: "this server is not waiting for its nodes" }, 409);
  return answer({ ok: true, hold: bootHoldStatus() });
}
