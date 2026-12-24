/**
 * The private channel with the Rust server in front (`server-rs/`).
 *
 * Bun treats a loopback caller as the owner. Behind a front every request arrives
 * from loopback, so the address that counts is the one the front saw, and it is
 * believed only with the per-boot secret. Without it the headers are dropped and
 * the request is what its own connection says it is.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { markViaTunnel } from "./tunnel";

const SECRET_HEADER = "x-topics-front";
const PEER_HEADER = "x-topics-front-peer";
const VIA_HEADER = "x-topics-front-via";
const SCHEME_HEADER = "x-topics-front-scheme";
const GATE_HEADER = "x-topics-front-gate";

/** Set when a front started this process. Read once and removed: agents inherit our environment. */
function takeEnv(name: string): string | null {
  const value = process.env[name] || null;
  delete process.env[name];
  return value;
}

let secret = takeEnv("TOPICS_FRONT_SECRET");
const startedBehind = secret !== null;
const publicPort = Number(takeEnv("TOPICS_FRONT_PUBLIC_PORT") ?? NaN);

/** The port clients call, when a front started us; `null` otherwise. */
export function frontPublicPort(): number | null {
  return startedBehind && Number.isInteger(publicPort) ? publicPort : null;
}

/** A new secret for a front this process is about to start. */
export function openChannel(): string {
  secret = randomBytes(32).toString("hex");
  return secret;
}

export function closeChannel(): void {
  secret = null;
}

const callers = new WeakMap<Request, { address: string; secure: boolean }>();

/** Was this request forwarded by a front that holds the secret? Set by `adoptFrontCaller`. */
export function cameThroughFront(req: Request): boolean {
  return callers.has(req);
}

/**
 * What the front's access gate decided (`server-rs/src/gate.rs`). The front reads
 * the database and never writes it: `touch` and `markNode` are written here.
 */
export interface FrontVerdict {
  method: string;
  path: string;
  /** The database file the front decided on. */
  db: string;
  identity: {
    role: "owner" | "guest";
    deviceId: string | null;
    principal: { principals: Array<{ kind: "device" | "person" | "org"; id: string }>; confined: boolean; rev: number } | null;
    delegatedAuthorizationId?: string;
    delegatedCapabilityId?: string;
  } | null;
  refusal: { status: number; code: string; error: string } | null;
  touch: string | null;
  markNode: string | null;
}

const verdicts = new WeakMap<Request, FrontVerdict>();

/** The verdict that came with this request, from a front that holds the secret. */
export function frontVerdict(req: Request): FrontVerdict | null {
  return verdicts.get(req) ?? null;
}

/** What the front needs to run the gate, asked once when it starts. */
export interface FrontGateInfo {
  enabled: boolean;
  db: string;
  stateFile: string;
  authOff: boolean;
  allowedOrigins: string;
}

/** Answers the front's question about the gate; `null` for any other request. */
export function answerFrontGate(req: Request, info: () => FrontGateInfo): Response | null {
  return askedByFront(req, "/__front/gate") ? Response.json(info()) : null;
}

/** A socket frame a slice of the front wants every client to get: Bun holds the sockets. `null` for any other request. */
export function answerFrontPublish(req: Request, publish: (frame: object) => void): Promise<Response> | null {
  if (req.method !== "POST" || !askedByFront(req, "/__front/publish")) return null;
  return req.json().then(
    (frame: unknown) => {
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) return new Response("Bad Request", { status: 400 });
      publish(frame);
      return new Response(null, { status: 204 });
    },
    () => new Response("Bad Request", { status: 400 }),
  );
}

function holds(presented: string): boolean {
  if (!secret) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Records what the front says about its caller. Called by the listener before
 * anything reads the request. The headers never reach a route.
 */
export function adoptFrontCaller(req: Request): void {
  const presented = req.headers.get(SECRET_HEADER);
  if (presented === null) return;
  const address = req.headers.get(PEER_HEADER);
  if (address !== null && holds(presented)) {
    callers.set(req, { address, secure: req.headers.get(SCHEME_HEADER) === "https" });
    if (req.headers.get(VIA_HEADER) === "tunnel") markViaTunnel(req);
    const verdict = req.headers.get(GATE_HEADER);
    // Unreadable = no verdict: Bun's own gate then decides.
    if (verdict !== null) {
      try {
        verdicts.set(req, JSON.parse(verdict) as FrontVerdict);
      } catch { /* decided here instead */ }
    }
  }
  for (const name of [SECRET_HEADER, PEER_HEADER, VIA_HEADER, SCHEME_HEADER, GATE_HEADER]) req.headers.delete(name);
}

/**
 * A question of the front itself, not a request it forwarded: it carries the
 * secret and no caller. Every forwarded request carries the secret too, so
 * without the second half anybody could ask through the front.
 */
export function askedByFront(req: Request, path: string): boolean {
  const presented = req.headers.get(SECRET_HEADER);
  return presented !== null && !req.headers.has(PEER_HEADER) && new URL(req.url).pathname === path && holds(presented);
}

/** The front asks whether this is the server it started, before trusting the port. */
export function answerFrontPing(req: Request): Response | null {
  return askedByFront(req, "/__front/ping") ? new Response(`front-pid=${process.pid};`) : null;
}

/** The address of whoever is asking: the one place that may call `requestIP`. */
export function peerAddress(server: { requestIP(req: Request): { address: string } | null } | null | undefined, req: Request): string | null {
  return callers.get(req)?.address ?? server?.requestIP(req)?.address ?? null;
}

/** `http` or `https` as the CLIENT spoke it: the hop behind the front is always plain. */
export function publicUrl(req: Request): URL {
  const url = new URL(req.url);
  const caller = callers.get(req);
  if (caller) url.protocol = caller.secure ? "https:" : "http:";
  return url;
}
