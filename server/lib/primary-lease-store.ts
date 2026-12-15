/**
 * Where the primary lease lives (track T22 of `nodo-principale-a-mano`,
 * MACHINE-26): one small JSON object in an S3-compatible bucket (R2 in this
 * fleet, but nothing here names a provider, an account or a bucket).
 *
 * The object is only ever written with a conditional request: `If-Match` on the
 * ETag last read, or `If-None-Match: *` for the very first copy, which only a
 * person creates. A lost race answers 412 and is reported as a conflict, never
 * retried as if nothing happened.
 *
 * Settings come from the environment, credentials from the secret store by
 * name. With none of the settings present the lease is off and the server
 * behaves exactly as before the lease existed.
 */
import { createHash, createHmac } from "node:crypto";

/** The states the object goes through. The values are the ones written in the spec. */
export type LeaseState = "fatto" | "in_corso" | "dimesso";

export interface LeaseObject {
  epoch: number;
  machineId: string;
  state: LeaseState;
  /**
   * Bumped on every write. An S3 ETag is the MD5 of the body, so a renewal that
   * wrote the same bytes would keep the same ETag, and an observer waiting for
   * a still ETag would take a live holder for a dead one.
   */
  seq: number;
  /** During a transfer: the machine that held the previous epoch, the only one allowed to resume it. */
  from?: string;
  /**
   * The process that wrote it (track T23). Two processes of one machine share its
   * id (a copy of the DB carries the machine row), so "this object is mine" is
   * machine AND nonce. Absent on an object a person created by hand.
   */
  nonce?: string;
  /** During a transfer: the process of `from`, so only that one resumes it. */
  fromNonce?: string;
}

export type LeaseRead = { kind: "found"; etag: string; lease: LeaseObject } | { kind: "missing" };
export type LeaseWrite = { kind: "written"; etag: string } | { kind: "conflict" };
export type WriteCondition = { ifMatch: string } | { ifNoneMatch: "*" };

/** Every call may throw (network, 5xx, timeout through the signal): the caller counts it as a failed call. */
export interface LeaseStore {
  read(signal: AbortSignal): Promise<LeaseRead>;
  write(lease: LeaseObject, condition: WriteCondition, signal: AbortSignal): Promise<LeaseWrite>;
}

const STATES: readonly LeaseState[] = ["fatto", "in_corso", "dimesso"];

/** The parsed object, or null for a body that is not one (treated as a failed read, never as a free lease). */
export function parseLeaseObject(text: string): LeaseObject | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (!Number.isSafeInteger(o.epoch) || (o.epoch as number) < 0) return null;
  if (typeof o.machineId !== "string" || !o.machineId || o.machineId.length > 128) return null;
  if (!STATES.includes(o.state as LeaseState)) return null;
  if (!Number.isSafeInteger(o.seq) || (o.seq as number) < 0) return null;
  for (const field of ["from", "nonce", "fromNonce"] as const) {
    if (o[field] !== undefined && (typeof o[field] !== "string" || (o[field] as string).length > 128)) return null;
  }
  return {
    epoch: o.epoch as number, machineId: o.machineId, state: o.state as LeaseState, seq: o.seq as number,
    ...(typeof o.from === "string" ? { from: o.from } : {}),
    ...(typeof o.nonce === "string" ? { nonce: o.nonce } : {}),
    ...(typeof o.fromNonce === "string" ? { fromNonce: o.fromNonce } : {}),
  };
}

// --- Settings -------------------------------------------------------------

export const LEASE_ENDPOINT_ENV = "TOPICS_PRIMARY_LEASE_ENDPOINT";
export const LEASE_BUCKET_ENV = "TOPICS_PRIMARY_LEASE_BUCKET";
export const LEASE_KEY_ENV = "TOPICS_PRIMARY_LEASE_KEY";
export const LEASE_REGION_ENV = "TOPICS_PRIMARY_LEASE_REGION";
/** The secret-store NAME of the credentials, a JSON `{"accessKeyId": ..., "secretAccessKey": ...}`. */
export const LEASE_CREDENTIALS_SECRET_ENV = "TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET";

export interface LeaseSettings {
  endpoint: string;
  bucket: string;
  key: string;
  region: string;
  credentialsSecret: string;
}

/**
 * `off`: no setting at all, the lease does not exist. `broken`: some settings
 * but not all. A broken lease is still a lease: the server holds its writes
 * and says what is missing, rather than silently running without one.
 */
export type LeaseConfig =
  | { kind: "off" }
  | { kind: "on"; settings: LeaseSettings }
  | { kind: "broken"; missing: string[] };

export function leaseConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LeaseConfig {
  const read = (name: string) => env[name]?.trim() || undefined;
  const endpoint = read(LEASE_ENDPOINT_ENV);
  const bucket = read(LEASE_BUCKET_ENV);
  const credentialsSecret = read(LEASE_CREDENTIALS_SECRET_ENV);
  const key = read(LEASE_KEY_ENV);
  const region = read(LEASE_REGION_ENV);
  if (!endpoint && !bucket && !credentialsSecret && !key && !region) return { kind: "off" };
  const missing = [
    !endpoint && LEASE_ENDPOINT_ENV, !bucket && LEASE_BUCKET_ENV, !credentialsSecret && LEASE_CREDENTIALS_SECRET_ENV,
  ].filter((m): m is string => !!m);
  if (endpoint && !/^https:\/\//.test(endpoint)) missing.push(`${LEASE_ENDPOINT_ENV} (https only)`);
  if (missing.length > 0) return { kind: "broken", missing };
  return {
    kind: "on",
    settings: { endpoint: endpoint!.replace(/\/+$/, ""), bucket: bucket!, key: key ?? "primary-lease.json", region: region ?? "auto", credentialsSecret: credentialsSecret! },
  };
}

// --- S3 signature (AWS Signature Version 4) --------------------------------

export interface S3Credentials { accessKeyId: string; secretAccessKey: string }

const sha256Hex = (data: string) => createHash("sha256").update(data).digest("hex");
const keyedHash = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding of one path segment, as SigV4 wants it. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The headers to send with a signed request: every header passed in plus
 * `x-amz-date`, `x-amz-content-sha256` and `authorization`. All of them are signed.
 */
export function signS3Request(input: {
  method: string; url: string; headers: Record<string, string>; body: string;
  credentials: S3Credentials; region: string; now: Date;
}): Record<string, string> {
  const url = new URL(input.url);
  const signedAt = input.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = signedAt.slice(0, 8);
  const payloadHash = sha256Hex(input.body);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v.trim();
  headers.host = url.host;
  headers["x-amz-date"] = signedAt;
  headers["x-amz-content-sha256"] = payloadHash;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const path = url.pathname.split("/").map((s) => encodeSegment(decodeURIComponent(s))).join("/");
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [encodeSegment(k), encodeSegment(v)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join("&");
  const canonical = [input.method, path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", signedAt, scope, sha256Hex(canonical)].join("\n");
  const key = keyedHash(keyedHash(keyedHash(keyedHash(`AWS4${input.credentials.secretAccessKey}`, day), input.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const { host: _host, ...sent } = headers;
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** Reads the credentials JSON a secret holds; null for anything else (the value itself is never logged). */
export function parseCredentials(value: string | null): S3Credentials | null {
  if (!value) return null;
  try {
    const o = JSON.parse(value) as Record<string, unknown>;
    if (typeof o.accessKeyId === "string" && o.accessKeyId && typeof o.secretAccessKey === "string" && o.secretAccessKey) {
      return { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey };
    }
  } catch { /* not JSON */ }
  return null;
}

/** The lease object on an S3-compatible bucket, path-style addressing. */
export function createS3LeaseStore(settings: LeaseSettings, deps: {
  credentials: () => Promise<S3Credentials | null>;
  fetch?: typeof fetch;
  now?: () => Date;
}): LeaseStore {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const url = `${settings.endpoint}/${encodeSegment(settings.bucket)}/${settings.key.split("/").map(encodeSegment).join("/")}`;
  const signed = async (method: "GET" | "PUT", headers: Record<string, string>, body: string, signal: AbortSignal) => {
    const credentials = await deps.credentials();
    if (!credentials) throw new Error(`the secret named in ${LEASE_CREDENTIALS_SECRET_ENV} is missing or unreadable`);
    const sent = signS3Request({ method, url, headers, body, credentials, region: settings.region, now: now() });
    return doFetch(url, { method, headers: sent, body: method === "PUT" ? body : undefined, signal });
  };
  return {
    async read(signal) {
      const res = await signed("GET", {}, "", signal);
      if (res.status === 404) { await res.body?.cancel(); return { kind: "missing" }; }
      if (!res.ok) { await res.body?.cancel(); throw new Error(`lease read answered ${res.status}`); }
      const etag = res.headers.get("etag");
      const lease = parseLeaseObject(await res.text());
      if (!etag || !lease) throw new Error("lease read answered without an ETag or with an unreadable object");
      return { kind: "found", etag, lease };
    },
    async write(lease, condition, signal) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if ("ifMatch" in condition) headers["if-match"] = condition.ifMatch;
      else headers["if-none-match"] = "*";
      const res = await signed("PUT", headers, JSON.stringify(lease), signal);
      await res.body?.cancel();
      // 412: the ETag moved. 409: S3 answers it to the loser of two conditional writes in flight together.
      if (res.status === 412 || res.status === 409) return { kind: "conflict" };
      if (!res.ok) throw new Error(`lease write answered ${res.status}`);
      const etag = res.headers.get("etag");
      if (!etag) throw new Error("lease write answered without an ETag");
      return { kind: "written", etag };
    },
  };
}

/**
 * The refusal of a switch, a reclaim or a received switch bundle while the lease is
 * configured, else null: those paths move the primary around the lease.
 */
export function leaseRefusal(env: NodeJS.ProcessEnv = process.env): { code: string; error: string } | null {
  if (leaseConfigFromEnv(env).kind === "off") return null;
  return {
    code: "lease_on",
    error: "the primary lease is configured: this command would move the primary around it. Stop the service here, then run `bun run primary claim` on the other machine",
  };
}
