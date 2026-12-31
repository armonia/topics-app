/**
 * The person's signature on the actions that control the agents (card 023cba88).
 *
 * The interface mark (`X-Topics-Action-Origin: interface`) is a header: any
 * process of the user can add it to a curl. For the few actions where an agent
 * acting alone would skip a review or grant itself a permission, the desktop
 * app signs the request with an Ed25519 private key that lives in the system
 * keychain and that only the app reads. The server keeps the PUBLIC half only
 * (`person-key-store.ts` says where).
 *
 * A request is the person's when it carries no agent credential AND comes
 * through one of the channels an agent does not hold:
 *   - the server itself (`internalRequest`: the digest replies, the board's own calls);
 *   - the app, with a valid signature, or the phone's PWA with a passkey (a paired device's cookie alone is not enough);
 *   - anyone, while no key is registered, unless `TOPICS_REQUIRE_PERSON_SIGNATURE=1`. On macOS only where the
 *     owner of the Mac chose it: a root-owned file `person-protection` that says `off`, next to the key's anchor
 *     (`noKeyRefuses` says why it takes root). With a key registered that file counts for nothing.
 *
 * Signature v2 covers method, path with query, the body's digest, a time and a
 * nonce usable once, so a header copied off one request signs nothing else.
 */
import { createHash, verify, type KeyObject } from "node:crypto";
import type { Database } from "bun:sqlite";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { isInternalRequest } from "./abort-cause";
import { codeChannelConfigured, consumePersonKeyCode } from "./person-key-code";
import { announceEnrollRequest, consumePersonKeyApproval, mayAnnounceEnrollRequest } from "./person-key-approval";
import { RootFileNotWritten, currentPersonKey, keyFingerprint, observePersonKey, personKeyStore, readRootFile, rootAnchorPath, toPublicKey } from "./person-key-store";
import { PASSKEY_HEADER, passkeyAssertionIsValid, readPasskeys } from "./person-passkey";
import { resolveRequestSigner } from "./request-signer";

export const PERSON_SIGNATURE_HEADER = "X-Topics-Person-Signature";
/** A signature older (or newer) than this is a replay, not a gesture. */
const SIGNATURE_WINDOW_MS = 60_000;
const NONCE_SHAPE = /^[0-9a-f]{32}$/;

/** Nonce to the time its entry may go: a nonce is usable once inside the window. */
const usedNonces = new Map<string, number>();

/** What the app signs, byte for byte (the client builds the same string). */
function signedPayload(method: string, target: string, bodyDigest: string, ts: string, nonce: string): string {
  return `v2\n${method.toUpperCase()}\n${target}\n${bodyDigest}\n${ts}\n${nonce}`;
}

const sha256Hex = (bytes: ArrayBuffer | Uint8Array): string => createHash("sha256").update(new Uint8Array(bytes as ArrayBuffer)).digest("hex");

function checkSignature(key: KeyObject, payload: string, signatureBase64: string): boolean {
  try {
    // P-256 (Secure Enclave) signs the SHA-256 of the payload, DER encoded; Ed25519 signs the payload itself.
    const algorithm = key.asymmetricKeyType === "ec" ? "sha256" : null;
    return verify(algorithm, Buffer.from(payload), key, Buffer.from(signatureBase64, "base64"));
  } catch { return false; }
}

/**
 * The body's digest, taken BEFORE a route reads the body (the front door calls this for any request that
 * carries a signature). A route that reads first and asks later would otherwise find nothing to hash.
 */
const bodyDigests = new WeakMap<Request, Promise<string | null>>();
export function rememberRequestBody(req: Request): Promise<string | null> {
  let digest = bodyDigests.get(req);
  if (!digest) {
    digest = req.bodyUsed
      ? Promise.resolve(null)
      : req.clone().arrayBuffer().then(sha256Hex, () => null);
    bodyDigests.set(req, digest);
  }
  return digest;
}

/** Records a nonce as used, with no await before the write; false when it was already seen. */
function consumeNonce(nonce: string, now: number): boolean {
  if (usedNonces.has(nonce)) return false;
  for (const [seen, until] of usedNonces) if (until <= now) usedNonces.delete(seen);
  usedNonces.set(nonce, now + 2 * SIGNATURE_WINDOW_MS);
  return true;
}

async function signatureIsValid(req: Request, key: KeyObject, now: number): Promise<boolean> {
  const header = req.headers.get(PERSON_SIGNATURE_HEADER)?.trim();
  if (!header) return false;
  const parts = header.split(".");
  if (parts.length !== 3) return false;
  const [tsText, nonce, signature] = parts as [string, string, string];
  if (!/^\d{1,16}$/.test(tsText) || !NONCE_SHAPE.test(nonce) || !signature) return false;
  const ts = Number(tsText);
  if (Math.abs(now - ts) > SIGNATURE_WINDOW_MS) return false;
  const digest = await rememberRequestBody(req);
  if (digest === null) return false;
  const url = new URL(req.url);
  if (!checkSignature(key, signedPayload(req.method, url.pathname + url.search, digest, tsText, nonce), signature)) return false;
  // Consumed only by a VALID signature, and with no await between the check and the write.
  return consumeNonce(nonce, now);
}

/** A passkey assertion on this request (the PWA on a phone): same payload, same nonce store as the Mac key. */
async function passkeyIsValid(req: Request, now: number): Promise<boolean> {
  const header = req.headers.get(PASSKEY_HEADER)?.trim();
  if (!header) return false;
  const [tsText, nonce] = header.split(".");
  if (!tsText || !nonce || !/^\d{1,16}$/.test(tsText) || !NONCE_SHAPE.test(nonce)) return false;
  const digest = await rememberRequestBody(req);
  if (digest === null) return false;
  const url = new URL(req.url);
  const verdict = passkeyAssertionIsValid(header, signedPayload(req.method, url.pathname + url.search, digest, tsText, nonce), Number(tsText), now);
  return verdict !== null && consumeNonce(nonce, now);
}

async function decide(req: Request, db: Database | null | undefined, home: string, now: number): Promise<boolean> {
  if (resolveRequestSigner(req, db, home).kind !== "human") return false;
  // A paired device's cookie is not a signature, on any system.
  if (isInternalRequest(req)) return true;
  if (await passkeyIsValid(req, now)) return true;
  const registered = await currentPersonKey(home);
  if (!registered) return !noKeyRefuses();
  return signatureIsValid(req, registered.key, now);
}

/** The file, in the folder of the root anchor, where the owner of the machine says `off`. */
const PROTECTION_FILE = "person-protection";

/**
 * Is this request signed with the key of the desktop app, and with nothing less?
 * For what belongs to THIS machine alone (its home folder, HOME-FILE-02): the
 * channels `isVerifiedPerson` also accepts, a paired phone, its passkey, a machine
 * where no key was registered yet, prove the person or nothing, never the app here.
 */
export async function isSignedByThisApp(req: Request, db: Database | null | undefined, home: string = topicsHome(), now: number = Date.now()): Promise<boolean> {
  if (resolveRequestSigner(req, db, home).kind !== "human") return false;
  const registered = await currentPersonKey(home);
  return !!registered && signatureIsValid(req, registered.key, now);
}

/**
 * Without a registered key, are the reserved actions refused? Behind the root anchor (macOS) yes: there
 * "no key" is either a fresh install (the app registers one) or a deleted file (an attack), and neither may
 * open the door, whatever the environment says. The one way out is a choice only root can write: the file
 * `person-protection`, holding `off`, under the same checks as the key (`readRootFile`). No route writes it.
 * Where it is valid, and off macOS, the old compat door holds unless `TOPICS_REQUIRE_PERSON_SIGNATURE=1`.
 */
function noKeyRefuses(): boolean {
  if (rootAnchorPath() !== null && readRootFile(PROTECTION_FILE) !== "off") return true;
  return process.env.TOPICS_REQUIRE_PERSON_SIGNATURE === "1";
}

/** Does the request carry a signature or a passkey, whatever it is worth? What it signs is then the request's own bytes. */
export function carriesPersonSignature(req: Request): boolean {
  return !!req.headers.get(PERSON_SIGNATURE_HEADER)?.trim() || !!req.headers.get(PASSKEY_HEADER)?.trim();
}

/** One verdict per request: a second look would find the nonce already spent. */
const verdicts = new WeakMap<Request, Promise<boolean>>();

/**
 * Is this request the person's, for an action reserved to them? No agent credential
 * (`resolveRequestSigner`) AND one of the channels in the header of this file.
 */
export function isVerifiedPerson(req: Request, db: Database | null | undefined, home: string = topicsHome(), now: number = Date.now()): Promise<boolean> {
  let verdict = verdicts.get(req);
  if (!verdict) {
    verdict = decide(req, db, home, now);
    verdicts.set(req, verdict);
  }
  return verdict;
}

/**
 * Is this request the person's by the interface alone (no agent credential, no signature)? For the oks on
 * cards, which the board closes under its own name (card b08e24b5), and for the confirmation of a mail or a
 * Google write (card b1e75300): both ask for a click and nothing more. Actions that widen the agents' permissions never use this: they use `isVerifiedPerson`.
 */
export function isPersonByInterface(req: Request, db: Database | null | undefined, home: string = topicsHome()): boolean {
  return resolveRequestSigner(req, db, home).kind === "human";
}

/**
 * Is this request the person's, for a setting of their own (where the notices go, the weekly budgets)?
 * With a key registered, `isVerifiedPerson`. With none, the interface is enough: registering a key behind the
 * root anchor needs a paired phone, and a fresh Mac without one could never change the setting. An agent cannot
 * bring that case back, the key file is root's. `TOPICS_REQUIRE_PERSON_SIGNATURE=1` still asks for the signature.
 * The weekly budgets use it too, though a cap does give agents something: the person keeps the key off and takes
 * the risk that a local process copying the interface mark, with no credential, passes.
 */
export async function isPersonForOwnSetting(req: Request, db: Database | null | undefined, home: string = topicsHome()): Promise<boolean> {
  if (await isVerifiedPerson(req, db, home)) return true;
  if (process.env.TOPICS_REQUIRE_PERSON_SIGNATURE === "1" || !isPersonByInterface(req, db, home)) return false;
  return (await currentPersonKey(home)) === null;
}

/**
 * May this request start a payment (the subscription checkout)? With a key registered, `isVerifiedPerson`.
 * With none, nothing is asked, on any system and whatever the environment says: paying was not a signed action,
 * and a fresh installation must stay able to subscribe. This covers only the payment that goes through this
 * server: one an agent makes from a browser or a terminal never gets here.
 */
export async function mayStartPayment(req: Request, db: Database | null | undefined, home: string = topicsHome()): Promise<boolean> {
  if ((await currentPersonKey(home)) === null) return true;
  return isVerifiedPerson(req, db, home);
}

/**
 * The 403 an agent gets on a reserved action. What holds differs: signed actions need the person's key, while
 * the confirmation of a mail or a Google write only refuses a request carrying an agent credential. A local
 * process imitating the interface is NOT refused there, by choice (one click, no signature).
 */
const PERSON_ONLY_CODE = "person_only";

/** Where a phone opens this installation; set by `boot/relay.ts`, null while there is no relay. */
let phoneLink: () => string | null = () => null;
export function setPhoneLinkSource(source: () => string | null): void {
  phoneLink = source;
}

export function personOnlyBody(what: string): { error: string; code: string; link?: string } {
  // A person away from the Mac (a message on a channel) is sent to the PWA, where the passkey signs: the
  // installation's door on the relay when there is one, nothing otherwise (no address is ever written in the code).
  const link = phoneLink();
  const body = { error: `${what} is a control on the agents: only the person can do it, from the Topics app. A request carrying an agent credential is refused`, code: PERSON_ONLY_CODE };
  return link ? { ...body, error: `${body.error}. From a phone, open ${link} and approve it with the passkey`, link } : body;
}

export type EnrollOutcome = { ok: true; replaced: boolean } | { ok: false; status: number; error: string };

/** Signature of a replacement: `<ts>.<nonce>.<signature>` over `enroll\n<new key>\n<ts>\n<nonce>`, once and within the window. */
function replaceSignatureIsValid(current: KeyObject, next: string, header: unknown, now: number): boolean {
  if (typeof header !== "string") return false;
  const parts = header.split(".");
  if (parts.length !== 3) return false;
  const [tsText, nonce, signature] = parts as [string, string, string];
  if (!/^\d{1,16}$/.test(tsText) || !NONCE_SHAPE.test(nonce) || !signature) return false;
  if (Math.abs(now - Number(tsText)) > SIGNATURE_WINDOW_MS || usedNonces.has(nonce)) return false;
  if (!checkSignature(current, `enroll\n${next}\n${tsText}\n${nonce}`, signature)) return false;
  usedNonces.set(nonce, now + 2 * SIGNATURE_WINDOW_MS);
  return true;
}

/**
 * Registers the app's public key. The same key again is a no-op. A different key needs the current key's
 * signature over `enroll\n<new key>\n<ts>\n<nonce>` (a gesture, once) or the person's approval of its
 * fingerprint: behind the root anchor (macOS) signed with the phone's passkey (`person-key-approval.ts`), from
 * a code on the owner's verified channel elsewhere. Off macOS the first key needs the code too, so a process
 * that deleted the file cannot enrol its own. Behind the anchor, with a passkey and no approval, the phone is
 * told and the answer is 403. With no passkey nobody could approve: the administrator prompt is the gesture.
 */
export async function enrollPersonKey(home: string, publicKey: unknown, replaceSignature: unknown, code?: unknown, now: number = Date.now()): Promise<EnrollOutcome> {
  if (typeof publicKey !== "string" || !toPublicKey(publicKey)) return { ok: false, status: 400, error: "publicKey must be 32 (Ed25519) or 64 (P-256) raw bytes in base64" };
  const next = publicKey.trim();
  const anchored = rootAnchorPath() !== null;
  // Behind the root anchor only the Secure Enclave curve counts: a 32-byte Ed25519 key is a software key.
  if (anchored && Buffer.from(next, "base64").length !== 64) return { ok: false, status: 400, error: "on this system the key must be a P-256 key (64 raw bytes) from the Secure Enclave" };
  const current = await currentPersonKey(home);
  if (current && current.raw === next) return { ok: true, replaced: false };
  const signed = !!current && replaceSignatureIsValid(current.key, next, replaceSignature, now);
  // Behind the anchor only a passkey can approve: with none, the key goes straight to the administrator prompt.
  const promptAlone = anchored && !signed && readPasskeys().length === 0;
  if (!signed && !promptAlone) {
    if (anchored) {
      const fingerprint = keyFingerprint(next);
      if (!consumePersonKeyApproval(fingerprint, now)) {
        if (mayAnnounceEnrollRequest(now)) announceEnrollRequest(fingerprint);
        return { ok: false, status: 403, error: `the key ${fingerprint} needs the approval of the person, signed with the passkey of the phone` };
      }
    } else {
      const needsCode = !!current || codeChannelConfigured();
      if (needsCode && !consumePersonKeyCode(code)) {
        return { ok: false, status: 403, error: current
          ? "a key is already enrolled: replacing it needs a signature by the current one or a code from the verified channel"
          : "enrolling a key needs the code sent on the verified channel" };
      }
    }
  }
  // The root anchor writes only if the person confirms the administrator prompt: an agent cannot.
  // A refused prompt with nobody to ask answers 409: the app stops instead of asking again, one prompt per gesture.
  try { await personKeyStore(home).write(next, !!current); } catch (error) {
    const why = !anchored ? "a key was registered a moment ago: retry"
      : error instanceof RootFileNotWritten ? error.message
      : "the key was not installed: it needs the person at the administrator prompt";
    return { ok: false, status: anchored && !promptAlone ? 403 : 409, error: why };
  }
  observePersonKey(next);
  return { ok: true, replaced: !!current };
}

/** What the app may know about the registered key: whether there is one and its fingerprint, never the key. */
export async function personKeyStatus(home: string): Promise<{ enrolled: boolean; fingerprint: string | null; codeChannel: boolean }> {
  const current = await currentPersonKey(home);
  return { enrolled: !!current, fingerprint: current ? keyFingerprint(current.raw) : null, codeChannel: codeChannelConfigured() };
}
