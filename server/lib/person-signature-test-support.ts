/**
 * The app's side of the person's signature, for tests: a key pair, the file
 * registration the server keeps off macOS, and a request signed the way the
 * desktop app signs it (v2: method, path with query, body digest, time, nonce).
 *
 * `personRequest` also does what the front door does for a signed request in
 * production (`rememberRequestBody`), because a route that reads its body first
 * could no longer be checked otherwise.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { topicsHome } from "../services/daemon-state";
import { PERSON_SIGNATURE_HEADER, rememberRequestBody } from "./person-signature";
import { currentPersonKey, personKeyStore } from "./person-key-store";

export const INTERFACE_MARK = { "X-Topics-Action-Origin": "interface" } as const;

export interface TestKey { privateKey: KeyObject; raw: string }

export function newKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  // The last 32 bytes of the SPKI DER are the raw key the app registers.
  return { privateKey, raw: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64") };
}

/** A P-256 pair, standing in for the Secure Enclave key: the raw public key is x then y, 64 bytes. */
export function newSecureEnclaveKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { privateKey, raw: publicKey.export({ format: "der", type: "spki" }).subarray(-64).toString("base64") };
}

/** Registers `key` as the person's, in the file store of the isolated test home. */
export async function enrollTestKey(key: TestKey = newKey()): Promise<TestKey> {
  // The state is written, not enrolled: the first key asks for a code, which only the tests of enrolment need.
  const current = await currentPersonKey(topicsHome());
  if (current && current.raw !== key.raw) throw new Error("test key not enrolled: another key is registered");
  if (!current) await personKeyStore(topicsHome()).write(key.raw, false);
  await currentPersonKey(topicsHome());
  return key;
}

export function clearTestKey(): void {
  rmSync(join(topicsHome(), "person-key.pub"), { force: true });
}

/** The old key's proof that the person replaces it with `next`: `<ts>.<nonce>.<signature>`, as the app builds it. */
export function replaceProof(oldKey: KeyObject, next: string, opts: { ts?: number; nonce?: string } = {}): string {
  const ts = String(opts.ts ?? Date.now());
  const nonce = opts.nonce ?? randomBytes(16).toString("hex");
  const signature = sign(oldKey.asymmetricKeyType === "ec" ? "sha256" : null, Buffer.from(`enroll\n${next}\n${ts}\n${nonce}`), oldKey).toString("base64");
  return `${ts}.${nonce}.${signature}`;
}

export interface SignOptions { ts?: number; nonce?: string; signedMethod?: string; signedTarget?: string; signedBody?: string }

/** The signature header for a request, with any part of what is signed overridable to forge a mismatch. */
export function signatureHeader(key: KeyObject, method: string, target: string, bodyText: string, opts: SignOptions = {}): Record<string, string> {
  const ts = String(opts.ts ?? Date.now());
  const nonce = opts.nonce ?? randomBytes(16).toString("hex");
  const digest = createHash("sha256").update(opts.signedBody ?? bodyText).digest("hex");
  const payload = `v2\n${(opts.signedMethod ?? method).toUpperCase()}\n${opts.signedTarget ?? target}\n${digest}\n${ts}\n${nonce}`;
  return { [PERSON_SIGNATURE_HEADER]: `${ts}.${nonce}.${sign(key.asymmetricKeyType === "ec" ? "sha256" : null, Buffer.from(payload), key).toString("base64")}` };
}

/** A request to `http://topics.test<target>`, signed when `key` is given, as the front door would see it. */
export async function personRequest(
  method: string, target: string, opts: { body?: unknown; headers?: Record<string, string>; key?: KeyObject; sign?: SignOptions } = {},
): Promise<Request> {
  const bodyText = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const headers: Record<string, string> = { "content-type": "application/json", ...opts.headers };
  if (opts.key) Object.assign(headers, signatureHeader(opts.key, method, target, bodyText, opts.sign));
  const req = new Request(`http://topics.test${target}`, { method, headers, ...(opts.body === undefined ? {} : { body: bodyText }) });
  if (headers[PERSON_SIGNATURE_HEADER]) await rememberRequestBody(req);
  return req;
}
