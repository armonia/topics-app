/**
 * POST /api/person-key  {publicKey, replaceSignature?}
 *   The desktop app registers the PUBLIC half of its signing key (card 023cba88). First key wins;
 *   changing it needs the current key's signature (`lib/person-signature.ts`).
 * GET  /api/person-key
 *   Whether a key is enrolled: the app uses it to know signing is live. Never returns the key.
 */
import { existsSync } from "node:fs";
import type { AppContext, RouteHandler } from "../types";
import { enrollPersonKey, personKeyPath } from "../lib/person-signature";
import { resolveRequestSigner } from "../lib/request-signer";
import { topicsHome } from "../services/daemon-state";

export function createPersonKeyRoutes(ctx: AppContext): RouteHandler {
  const { json, readJSON, db } = ctx;
  return async function personKeyRoutes(req, _url, pathname, method) {
    if (pathname !== "/api/person-key") return null;
    const home = topicsHome();
    if (method === "GET") return json({ enrolled: existsSync(personKeyPath(home)) });
    if (method !== "POST") return null;
    if (resolveRequestSigner(req, db, home).kind !== "human") return json({ error: "only the app enrols its key", code: "person_only" }, 403);
    const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
    const outcome = enrollPersonKey(home, body.publicKey, body.replaceSignature);
    return outcome.ok ? json({ enrolled: true, replaced: outcome.replaced }) : json({ error: outcome.error }, outcome.status);
  };
}
