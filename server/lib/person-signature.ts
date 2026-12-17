/**
 * The person's signature on the actions that control the agents (card 023cba88).
 *
 * The interface mark (`X-Topics-Action-Origin: interface`) is a header: any
 * process of the user can add it to a curl. For the few actions where an agent
 * acting alone would skip a review or grant itself a permission, the desktop
 * app signs the request with an Ed25519 private key that lives in the system
 * keychain and that only the app reads. The server keeps the PUBLIC half only,
 * so reading the server's files gives an agent nothing to sign with.
 *
 * Enrollment is trust-on-first-use: the first public key the app registers is
 * kept; a later one replaces it only when the current key signs the change.
 * With no key enrolled (web, headless, a fresh install) the server falls back
 * to the interface mark, unless `TOPICS_REQUIRE_PERSON_SIGNATURE=1`.
 */
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { topicsHome } from "../services/daemon-state";
import { resolveRequestSigner } from "./request-signer";

export const PERSON_SIGNATURE_HEADER = "X-Topics-Person-Signature";
/** A signature older (or newer) than this is a replay, not a gesture. */
export const SIGNATURE_WINDOW_MS = 60_000;

const ED25519_KEY_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type SignatureState = "valid" | "missing" | "invalid" | "not-enrolled";

export function personKeyPath(home: string = topicsHome()): string {
  return join(home, "person-key.pub");
}

/** The exact bytes the app signs: method, path without query, timestamp. */
export function signedPayload(method: string, pathname: string, ts: number | string): string {
  return `${method.toUpperCase()}\n${pathname}\n${ts}`;
}

function toKey(rawBase64: string): KeyObject | null {
  try {
    const raw = Buffer.from(rawBase64.trim(), "base64");
    if (raw.length !== 32) return null;
    return createPublicKey({ key: Buffer.concat([ED25519_KEY_PREFIX, raw]), format: "der", type: "spki" });
  } catch { return null; }
}

function enrolledKey(home: string): { key: KeyObject; raw: string } | null {
  const path = personKeyPath(home);
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf8").trim();
    const key = toKey(raw);
    return key ? { key, raw } : null;
  } catch { return null; }
}

function checkSignature(key: KeyObject, payload: string, signatureBase64: string): boolean {
  try { return verify(null, Buffer.from(payload), key, Buffer.from(signatureBase64, "base64")); } catch { return false; }
}

export function personSignatureState(req: Request, home: string = topicsHome(), now: number = Date.now()): SignatureState {
  const enrolled = enrolledKey(home);
  if (!enrolled) return "not-enrolled";
  const header = req.headers.get(PERSON_SIGNATURE_HEADER)?.trim();
  if (!header) return "missing";
  const dot = header.indexOf(".");
  if (dot < 1) return "invalid";
  const ts = Number(header.slice(0, dot));
  if (!Number.isFinite(ts) || Math.abs(now - ts) > SIGNATURE_WINDOW_MS) return "invalid";
  const { pathname } = new URL(req.url);
  return checkSignature(enrolled.key, signedPayload(req.method, pathname, header.slice(0, dot)), header.slice(dot + 1)) ? "valid" : "invalid";
}

/**
 * Is this request the person's, for an action reserved to them? The interface
 * mark with no agent credential (`resolveRequestSigner`) AND, once the app has
 * enrolled its key, a valid signature.
 */
export function isVerifiedPerson(req: Request, db: Database | null | undefined, home: string = topicsHome(), now: number = Date.now()): boolean {
  if (resolveRequestSigner(req, db, home).kind !== "human") return false;
  const state = personSignatureState(req, home, now);
  if (state === "valid") return true;
  return state === "not-enrolled" && process.env.TOPICS_REQUIRE_PERSON_SIGNATURE !== "1";
}

/** The 403 an agent gets on a reserved action: says why, and what is open to it instead. */
export const PERSON_ONLY_CODE = "person_only";
export function personOnlyBody(what: string): { error: string; code: string } {
  return { error: `${what} is a control on the agents: only the person can do it, from the Topics app. An agent cannot, with any header`, code: PERSON_ONLY_CODE };
}

export type EnrollOutcome = { ok: true; replaced: boolean } | { ok: false; status: number; error: string };

/** Registers the app's public key: first one wins, a change needs the current key's signature. */
export function enrollPersonKey(home: string, publicKey: unknown, replaceSignature: unknown): EnrollOutcome {
  if (typeof publicKey !== "string" || !toKey(publicKey)) return { ok: false, status: 400, error: "publicKey must be 32 raw bytes in base64" };
  const next = publicKey.trim();
  const current = enrolledKey(home);
  if (current && current.raw === next) return { ok: true, replaced: false };
  if (current) {
    if (typeof replaceSignature !== "string" || !checkSignature(current.key, `enroll\n${next}`, replaceSignature)) {
      return { ok: false, status: 403, error: "a key is already enrolled: replacing it needs a signature by the current one" };
    }
  }
  const path = personKeyPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${next}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort on filesystems without modes */ }
  return { ok: true, replaced: !!current };
}
