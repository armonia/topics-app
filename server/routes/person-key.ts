/**
 * POST /api/person-key  {publicKey, replaceSignature?}
 *   The desktop app registers the PUBLIC half of its signing key (card 023cba88), where the server has a
 *   registration door at all. On macOS it has none (409): the app writes the key into the system keychain
 *   and the server reads it from there. Elsewhere the first key wins and a change needs the current key's
 *   signature (`lib/person-signature.ts`).
 * GET  /api/person-key
 *   `{enrolled, fingerprint}`: the app uses it to know signing is live. Never returns the key.
 */
import type { AppContext, RouteHandler } from "../types";
import { enrollPersonKey, personKeyStatus } from "../lib/person-signature";
import { onPersonKeyChange } from "../lib/person-key-store";
import { resolveRequestSigner } from "../lib/request-signer";
import { topicsHome } from "../services/daemon-state";

export function createPersonKeyRoutes(ctx: AppContext): RouteHandler {
  const { json, readJSON, db } = ctx;
  // A change of the registered key reaches every screen, whoever observed it.
  onPersonKeyChange((change) => ctx.broadcastToAll?.(change));
  return async function personKeyRoutes(req, _url, pathname, method) {
    if (pathname !== "/api/person-key") return null;
    const home = topicsHome();
    if (method === "GET") return json(await personKeyStatus(home));
    if (method !== "POST") return null;
    if (resolveRequestSigner(req, db, home).kind !== "human") return json({ error: "only the app enrols its key", code: "person_only" }, 403);
    const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
    const outcome = await enrollPersonKey(home, body.publicKey, body.replaceSignature);
    return outcome.ok ? json({ enrolled: true, replaced: outcome.replaced }) : json({ error: outcome.error }, outcome.status);
  };
}
