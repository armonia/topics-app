/**
 * POST /api/person-key  {publicKey, replaceSignature?, code?}
 *   The app registers the PUBLIC half of its signing key (cards 023cba88, b08e24b5). The same key again is a
 *   no-op; another key needs the current key's signature or a code from the owner's verified channel; the
 *   first key needs the code too when a channel is configured (`lib/person-signature.ts`).
 * POST /api/person-key/code
 *   Sends a one-time code on the configured channel (`lib/person-key-code.ts`). 501 when none is configured.
 * POST /api/person-key/approve  {fingerprint}
 *   The person approves a key, signed with the phone's passkey (or the current key).
 * POST /api/person-passkey  {credentialId, publicKey, clientDataJSON}
 *   The phone's PWA registers its passkey. A paired phone only ASKS (403 `awaiting_approval`): the person says
 *   yes on the Mac with POST /api/person-passkey/approve, signed, then confirms the administrator prompt.
 * GET  /api/person-key
 *   `{enrolled, fingerprint, codeChannel}`: the app uses it to know signing is live. Never returns the key.
 */
import type { AppContext, RouteHandler } from "../types";
import { sendPersonKeyCode } from "../lib/person-key-code";
import { enrollPersonKey, isVerifiedPerson, personKeyStatus } from "../lib/person-signature";
import { announceEnrollRequest, approvePersonKey, consumePersonKeyApproval, mayAnnounceEnrollRequest, onEnrollRequest } from "../lib/person-key-approval";
import { onPersonKeyChange, rootAnchorPath } from "../lib/person-key-store";
import { installPasskey, parsePasskeyRegistration, readPasskeys } from "../lib/person-passkey";
import { readSessionCookie } from "../lib/device-auth";
import { resolveIdentity } from "../lib/identity";
import { sendNotice } from "../push-service";
import { resolveRequestSigner } from "../lib/request-signer";
import { topicsHome } from "../../scripts/lib/state/daemon-state";

/** A web push to the paired phone: a closed app learns of a key change too. Never blocks the check. */
function pushToPhone(payload: { title: string; body: string; tag: string }): void {
  sendNotice("decide", payload).catch((err) => console.warn("[person-key] push failed:", err?.message || err));
}

export function createPersonKeyRoutes(ctx: AppContext): RouteHandler {
  const { json, readJSON, db } = ctx;
  // A passkey approval is kept apart from a key's: `/api/person-key/approve` takes a bare fingerprint only.
  const passkeyApproval = (fingerprint: string) => `passkey:${fingerprint}`;
  /** A live device of the owner, not a screen, a node or a guest. It may ASK for a passkey, never decide. */
  const fromPairedPhone = (req: Request): boolean => {
    const cookie = req.headers.get("cookie");
    if (!readSessionCookie(cookie)) return false;
    try {
      const identity = resolveIdentity(db, cookie, false);
      return !!identity.device && !identity.confined && !identity.screen && !identity.node;
    } catch { return false; }
  };
  // A change of the registered key reaches every screen, whoever observed it.
  onPersonKeyChange((change) => {
    ctx.broadcastToAll?.(change);
    pushToPhone({ title: "Topics: signing key changed", body: change.to ? `The key that signs as you is now ${change.to}.` : "The key that signs as you was removed.", tag: "person-key" });
  });
  // A key asking for approval reaches the paired phone, a passkey asking for it reaches the Mac app.
  onEnrollRequest((fingerprint, kind) => {
    ctx.broadcastToAll?.({ type: "person-key:enroll-requested", fingerprint, ...(kind ? { kind } : {}) });
    if (!kind) pushToPhone({ title: "Topics: new signing key", body: `A key asks to sign as you (${fingerprint}). Open Topics to approve or ignore.`, tag: "person-key" });
  });
  return async function personKeyRoutes(req, _url, pathname, method) {
    const home = topicsHome();
    if (pathname === "/api/person-key/approve" || pathname === "/api/person-passkey/approve") {
      if (method !== "POST") return null;
      // A signature, never a cookie: the passkey for a key of the Mac, the Mac's key for a passkey of the phone.
      if (!(await isVerifiedPerson(req, db, home))) return json({ error: "only the person approves, with a signature", code: "person_only" }, 403);
      const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
      if (typeof body.fingerprint !== "string" || !/^[0-9a-f]{16}$/.test(body.fingerprint)) return json({ error: "fingerprint must be 16 hex digits" }, 400);
      approvePersonKey(pathname === "/api/person-passkey/approve" ? passkeyApproval(body.fingerprint) : body.fingerprint);
      return json({ approved: true });
    }
    if (pathname === "/api/person-key/code") {
      if (method !== "POST") return null;
      if (rootAnchorPath()) return json({ error: "the phone approves a key on this system: no code is sent" }, 501);
      if (resolveRequestSigner(req, db, home).kind !== "human") return json({ error: "only the app asks for a code", code: "person_only" }, 403);
      const sent = await sendPersonKeyCode();
      return sent.ok ? json({ sent: true }, 202) : json({ error: sent.error }, sent.status);
    }
    if (pathname === "/api/person-passkey") {
      if (method === "GET") return json({ passkeys: readPasskeys().map((k) => ({ credentialId: k.credentialId, rpId: k.rpId })) });
      if (method !== "POST") return null;
      const verified = await isVerifiedPerson(req, db, home);
      if (!verified && (resolveRequestSigner(req, db, home).kind !== "human" || !fromPairedPhone(req))) return json({ error: "only the paired phone asks to register a passkey", code: "person_only" }, 403);
      if (!rootAnchorPath()) return json({ error: "passkeys are kept in a root-owned file, which this system does not have" }, 501);
      const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
      const candidate = parsePasskeyRegistration(body);
      if (!candidate.ok) return json({ error: candidate.error }, candidate.status);
      // The paired phone's word is a cookie: the administrator prompt is not even opened without the Mac's yes.
      if (!verified && !consumePersonKeyApproval(passkeyApproval(candidate.fingerprint))) {
        if (mayAnnounceEnrollRequest()) announceEnrollRequest(candidate.fingerprint, "passkey");
        return json({ error: "approve this passkey in Topics on the Mac", code: "awaiting_approval", fingerprint: candidate.fingerprint }, 403);
      }
      const outcome = await installPasskey(candidate.passkey);
      if (outcome.ok) pushToPhone({ title: "Topics: passkey registered", body: `A passkey (${outcome.fingerprint}) can now approve reserved actions.`, tag: "person-key" });
      return outcome.ok ? json({ registered: true, fingerprint: outcome.fingerprint }) : json({ error: outcome.error }, outcome.status);
    }
    if (pathname !== "/api/person-key") return null;
    // `accepted`: a reserved write from this same caller would pass as it is. It only repeats the verdict the
    // routes give, so the app can ask before it shows a choice the server would refuse.
    if (method === "GET") return json({ ...(await personKeyStatus(home)), accepted: await isVerifiedPerson(req, db, home) });
    if (method !== "POST") return null;
    if (resolveRequestSigner(req, db, home).kind !== "human") return json({ error: "only the app enrols its key", code: "person_only" }, 403);
    const body = ((await readJSON(req).catch(() => null)) ?? {}) as Record<string, unknown>;
    const outcome = await enrollPersonKey(home, body.publicKey, body.replaceSignature, body.code);
    return outcome.ok ? json({ enrolled: true, replaced: outcome.replaced }) : json({ error: outcome.error }, outcome.status);
  };
}
