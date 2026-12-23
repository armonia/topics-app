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
  }
  for (const name of [SECRET_HEADER, PEER_HEADER, VIA_HEADER, SCHEME_HEADER]) req.headers.delete(name);
}

/** The front asks whether this is the server it started, before trusting the port. */
export function answerFrontPing(req: Request): Response | null {
  const presented = req.headers.get(SECRET_HEADER);
  if (presented === null || !req.url.endsWith("/__front/ping") || !holds(presented)) return null;
  return new Response(`front-pid=${process.pid};`);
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
