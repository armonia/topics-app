/**
 * The phone's passkey: the person's gesture away from the Mac (card b08e24b5).
 *
 * A paired phone's cookie says nothing the user's processes cannot fake (the devices table is theirs to write),
 * so on macOS it no longer opens the actions that widen the agents' permissions. The PWA signs them with a
 * passkey instead (WebAuthn, ES256, Face ID or Touch ID on the phone). The server keeps only the public keys,
 * in a root-owned file next to the Mac key's, written behind the administrator prompt.
 *
 * File `person-passkeys`: entries `credentialId:publicKey:rpId`, comma separated, every field base64url or a host.
 * Header `X-Topics-Passkey`: `ts.nonce.credentialId.authenticatorData.clientDataJSON.signature` (base64url).
 * The assertion's challenge is the sha256 of the same payload the Mac key signs, so it covers one request only.
 */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { RootFileNotWritten, readRootFile, writeRootFile } from "./person-key-store";

export const PASSKEY_HEADER = "X-Topics-Passkey";
const FILE = "person-passkeys";
const WINDOW_MS = 60_000;
const B64URL = /^[A-Za-z0-9_-]+$/;
const HOST = /^[A-Za-z0-9.-]{1,253}$/;

export interface Passkey { credentialId: string; publicKey: string; rpId: string }

const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const sha256 = (data: Uint8Array | string): Buffer => createHash("sha256").update(data).digest();

/** The registered passkeys: [] when the file is missing, not root-owned or not on macOS. */
export function readPasskeys(): Passkey[] {
  const text = readRootFile(FILE);
  if (!text) return [];
  const keys: Passkey[] = [];
  for (const entry of text.split(",")) {
    const [credentialId, publicKey, rpId] = entry.split(":");
    if (credentialId && publicKey && rpId && B64URL.test(credentialId) && B64URL.test(publicKey) && HOST.test(rpId)) keys.push({ credentialId, publicKey, rpId });
  }
  return keys;
}

const entryOf = (k: Passkey): string => `${k.credentialId}:${k.publicKey}:${k.rpId}`;

/**
 * First 16 hex of sha256 over the whole entry: what the phone, the Mac and the administrator prompt show. It
 * covers the public key, so an approval of it never carries over to another key under the same credential id.
 */
function passkeyFingerprint(passkey: Passkey): string {
  return sha256(entryOf(passkey)).toString("hex").slice(0, 16);
}

function toKey(publicKey: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? key : null;
  } catch { return null; }
}

export type PasskeyRegistration = { ok: true; fingerprint: string } | { ok: false; status: number; error: string };

export type PasskeyCandidate = { ok: true; passkey: Passkey; fingerprint: string } | { ok: false; status: number; error: string };

/** Reads a registration without writing anything: the passkey it asks for and its fingerprint. */
export function parsePasskeyRegistration(input: Record<string, unknown>): PasskeyCandidate {
  const { credentialId, publicKey, clientDataJSON } = input;
  if (typeof credentialId !== "string" || typeof publicKey !== "string" || typeof clientDataJSON !== "string"
    || !B64URL.test(credentialId) || !B64URL.test(publicKey) || !B64URL.test(clientDataJSON) || credentialId.length > 1024 || publicKey.length > 512) {
    return { ok: false, status: 400, error: "credentialId, publicKey and clientDataJSON must be base64url" };
  }
  if (!toKey(publicKey)) return { ok: false, status: 400, error: "only an ES256 (P-256) passkey is accepted" };
  let rpId = "";
  try {
    const data = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { type?: string; origin?: string };
    if (data.type !== "webauthn.create" || typeof data.origin !== "string") throw new Error("not a registration");
    rpId = new URL(data.origin).hostname;
  } catch { return { ok: false, status: 400, error: "clientDataJSON is not a passkey registration" }; }
  if (!HOST.test(rpId)) return { ok: false, status: 400, error: "unusable origin" };
  const passkey = { credentialId, publicKey, rpId };
  return { ok: true, passkey, fingerprint: passkeyFingerprint(passkey) };
}

/** Adds (or replaces) a passkey; the administrator prompt on the Mac names its fingerprint and must be confirmed. */
export async function installPasskey(passkey: Passkey): Promise<PasskeyRegistration> {
  const fingerprint = passkeyFingerprint(passkey);
  const next = [...readPasskeys().filter((k) => k.credentialId !== passkey.credentialId), passkey];
  try {
    await writeRootFile(FILE, next.map(entryOf).join(","), `Topics: register the passkey of your phone. Passkey fingerprint ${fingerprint}`);
  } catch (error) {
    return { ok: false, status: 403, error: error instanceof RootFileNotWritten ? error.message : "the administrator prompt was not confirmed: nothing was registered" };
  }
  return { ok: true, fingerprint };
}

/**
 * Is this assertion a valid passkey signature over exactly this request? `payload` is the string the Mac key signs
 * (method, path, body digest, time, nonce). The nonce is spent by the caller, only after this returns true.
 */
export function passkeyAssertionIsValid(header: string, payload: string, ts: number, now: number): { nonce: string } | null {
  const parts = header.trim().split(".");
  if (parts.length !== 6) return null;
  const [tsText, nonce, credentialId, authData, clientData, signature] = parts as [string, string, string, string, string, string];
  if (Number(tsText) !== ts || Math.abs(now - ts) > WINDOW_MS) return null;
  if (![credentialId, authData, clientData, signature].every((p) => B64URL.test(p))) return null;
  const entry = readPasskeys().find((k) => k.credentialId === credentialId);
  const key = entry && toKey(entry.publicKey);
  if (!entry || !key) return null;
  const auth = Buffer.from(authData, "base64url");
  // rpIdHash (32) + flags (1) + signCount (4): user present (1) and user verified (4) must both be set.
  // signCount is not checked: the platform passkeys registered here (iCloud Keychain, Google Password Manager) are
  // synced and always report 0, so it cannot reveal a clone. A replay is stopped by the single-use nonce.
  if (auth.length < 37 || !auth.subarray(0, 32).equals(sha256(entry.rpId)) || (auth[32]! & 0x05) !== 0x05) return null;
  const clientBytes = Buffer.from(clientData, "base64url");
  try {
    const data = JSON.parse(clientBytes.toString("utf8")) as { type?: string; challenge?: string; origin?: string };
    if (data.type !== "webauthn.get" || data.challenge !== b64u(sha256(payload))) return null;
    if (typeof data.origin !== "string" || new URL(data.origin).hostname !== entry.rpId) return null;
  } catch { return null; }
  try {
    return verify("sha256", Buffer.concat([auth, sha256(clientBytes)]), key, Buffer.from(signature, "base64url")) ? { nonce } : null;
  } catch { return null; }
}
