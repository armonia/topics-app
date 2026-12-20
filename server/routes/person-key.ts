/**
 * POST /api/person-key  {publicKey, replaceSignature?, code?}
 *   The app registers the PUBLIC half of its signing key (cards 023cba88, b08e24b5). The same key again is a
 *   no-op; another key needs the current key's signature or a code from the owner's verified channel; the
 *   first key needs the code too when a channel is configured (`lib/person-signature.ts`).
 * POST /api/person-key/code
 *   Sends a one-time code on the configured channel (`lib/person-key-code.ts`). 501 when none is configured.
 * GET  /api/person-key
 *   `{enrolled, fingerprint, codeChannel}`: the app uses it to know signing is live. Never returns the key.
 */
import type { AppContext, RouteHandler } from "../types";
import { sendPersonKeyCode } from "../lib/person-key-code";
import { enrollPersonKey, isPairedOwnerDevice, personKeyStatus } from "../lib/person-signature";
import { approvePersonKey, onEnrollRequest } from "../lib/person-key-approval";
import { onPersonKeyChange, rootAnchorPath } from "../lib/person-key-store";
import { resolveRequestSigner } from "../lib/request-signer";
import { topicsHome } from "../services/daemon-state";

export function createPersonKeyRoutes(ctx: AppContext): RouteHandler {
  const { json, readJSON, db } = ctx;
  // A change of the registered key reaches every screen, whoever observed it.
  onPersonKeyChange((change) => ctx.broadcastToAll?.(change));
  // A key asking for approval reaches the paired phone, whoever posted it.
  onEnrollRequest((fingerprint) => ctx.broadcastToAll?.({ type: "person-key:enroll-requested", fingerprint }));
  return async function personKeyRoutes(req, _url, pathname, method) {
    const home = topicsHome();
    if (pathname === "/api/person-key/approve") {
      if (method !== "POST") return null;
      // Only a device the owner paired: the interface mark and a signature are not enough, the phone is the point.
      if (resolveRequestSigner(req, db, home).kind !== "human" || !isPairedOwnerDevice(req, db)) return json({ error: "only the paired phone approves a key", code: "person_only" }, 403);
      const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
      if (typeof body.fingerprint !== "string" || !/^[0-9a-f]{16}$/.test(body.fingerprint)) return json({ error: "fingerprint must be 16 hex digits" }, 400);
      approvePersonKey(body.fingerprint);
      return json({ approved: true });
    }
    if (pathname === "/api/person-key/code") {
      if (method !== "POST") return null;
      if (rootAnchorPath()) return json({ error: "the phone approves a key on this system: no code is sent" }, 501);
      if (resolveRequestSigner(req, db, home).kind !== "human") return json({ error: "only the app asks for a code", code: "person_only" }, 403);
      const sent = await sendPersonKeyCode();
      return sent.ok ? json({ sent: true }, 202) : json({ error: sent.error }, sent.status);
    }
    if (pathname !== "/api/person-key") return null;
    if (method === "GET") return json(await personKeyStatus(home));
    if (method !== "POST") return null;
    if (resolveRequestSigner(req, db, home).kind !== "human") return json({ error: "only the app enrols its key", code: "person_only" }, 403);
    const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
    const outcome = await enrollPersonKey(home, body.publicKey, body.replaceSignature, body.code);
    return outcome.ok ? json({ enrolled: true, replaced: outcome.replaced }) : json({ error: outcome.error }, outcome.status);
  };
}
