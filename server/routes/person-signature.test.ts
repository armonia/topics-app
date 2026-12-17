/**
 * The person's signature on the controls over the agents (card 023cba88): once
 * the app has enrolled its public key, the interface mark alone no longer
 * passes, a valid Ed25519 signature on method, path and time is needed.
 *
 * @covers PERSON-SIG-01
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../db";
import type { AppContext, RouteHandler } from "../types";
import { createChatMoveRoutes } from "./chat-move";
import { createPersonKeyRoutes } from "./person-key";
import { enrollPersonKey, isVerifiedPerson, personKeyPath, PERSON_SIGNATURE_HEADER } from "../lib/person-signature";

const AGENT_TOKEN = "d".repeat(64);
const INTERFACE = { "X-Topics-Action-Origin": "interface" };
let root = "";
let home = "";
const homeBefore = process.env.TOPICS_HOME;

function newKey(): { privateKey: KeyObject; raw: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  // The last 32 bytes of the SPKI DER are the raw key the app registers.
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  return { privateKey, raw };
}

/** The wire contract the app signs: method, path without query, time. */
const signedPayload = (method: string, path: string, ts: number) => `${method.toUpperCase()}\n${path}\n${ts}`;

/** What the server makes of a request: valid, missing or invalid, read through its public verdict. */
function personSignatureState(req: Request, home: string): "valid" | "missing" | "invalid" {
  const marked = new Request(req, { headers: { ...Object.fromEntries(req.headers), ...INTERFACE } });
  if (isVerifiedPerson(marked, getDatabase(), home)) return "valid";
  return req.headers.get(PERSON_SIGNATURE_HEADER) ? "invalid" : "missing";
}

function signHeader(key: KeyObject, method: string, path: string, ts: number = Date.now()): Record<string, string> {
  const sig = sign(null, Buffer.from(signedPayload(method, path, ts)), key).toString("base64");
  return { [PERSON_SIGNATURE_HEADER]: `${ts}.${sig}` };
}

function request(path: string, method: string, headers: Record<string, string> = {}, body?: unknown): Request {
  return new Request(`http://x${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}

function ctx(): AppContext {
  return {
    db: getDatabase(),
    json: (data: unknown, status = 200) => Response.json(data, { status }),
    readJSON: async (req: Request) => req.json(),
    matchRoute: (pathname: string, pattern: string) => {
      const a = pathname.split("/"), b = pattern.split("/");
      if (a.length !== b.length) return null;
      const out: Record<string, string> = {};
      for (let i = 0; i < a.length; i++) {
        if (b[i]!.startsWith(":")) out[b[i]!.slice(1)] = a[i]!;
        else if (a[i] !== b[i]) return null;
      }
      return out;
    },
  } as unknown as AppContext;
}

async function route(make: (c: AppContext) => RouteHandler, req: Request): Promise<Response> {
  const url = new URL(req.url);
  return (await make(ctx())(req, url, url.pathname, req.method))!;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "person-sig-"));
  home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = home;
  initDatabase(resolve(import.meta.dir, "../.."), root);
});

afterAll(() => {
  try { closeDatabase(); } catch { /* setup may have failed */ }
  if (homeBefore === undefined) delete process.env.TOPICS_HOME;
  else process.env.TOPICS_HOME = homeBefore;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(personKeyPath(home), { force: true });
  getDatabase().run("DELETE FROM chat_move_grants");
});

describe("verifying the signature", () => {
  test("no key enrolled: the interface mark alone passes, an agent credential never", () => {
    expect(isVerifiedPerson(request("/x", "PUT", INTERFACE), getDatabase(), home)).toBe(true);
    expect(isVerifiedPerson(request("/x", "PUT"), getDatabase(), home)).toBe(false);
    expect(isVerifiedPerson(request("/x", "PUT", { ...INTERFACE, "x-daemon-token": AGENT_TOKEN }), getDatabase(), home)).toBe(false);
  });

  test("a key enrolled: the mark alone fails, a valid signature passes", () => {
    const k = newKey();
    expect(enrollPersonKey(home, k.raw, undefined)).toEqual({ ok: true, replaced: false });
    expect(isVerifiedPerson(request("/x", "PUT", INTERFACE), getDatabase(), home)).toBe(false);
    expect(personSignatureState(request("/x", "PUT", INTERFACE), home)).toBe("missing");
    expect(isVerifiedPerson(request("/x", "PUT", { ...INTERFACE, ...signHeader(k.privateKey, "PUT", "/x") }), getDatabase(), home)).toBe(true);
  });

  test("a signature for another path, method, key or time is refused", () => {
    const k = newKey();
    enrollPersonKey(home, k.raw, undefined);
    const state = (req: Request) => personSignatureState(req, home);
    expect(state(request("/y", "PUT", signHeader(k.privateKey, "PUT", "/x")))).toBe("invalid");
    expect(state(request("/x", "POST", signHeader(k.privateKey, "PUT", "/x")))).toBe("invalid");
    expect(state(request("/x", "PUT", signHeader(newKey().privateKey, "PUT", "/x")))).toBe("invalid");
    expect(state(request("/x", "PUT", signHeader(k.privateKey, "PUT", "/x", Date.now() - 120_000)))).toBe("invalid");
    expect(state(request("/x", "PUT", { [PERSON_SIGNATURE_HEADER]: "garbage" }))).toBe("invalid");
  });

  test("the query string is not signed: the same signature serves the path with any query", () => {
    const k = newKey();
    enrollPersonKey(home, k.raw, undefined);
    expect(personSignatureState(request("/x?a=1", "PUT", signHeader(k.privateKey, "PUT", "/x")), home)).toBe("valid");
  });
});

describe("enrolling the key", () => {
  test("the first key wins; a different one needs the current key's signature", () => {
    const first = newKey(), second = newKey();
    expect(enrollPersonKey(home, first.raw, undefined).ok).toBe(true);
    expect(enrollPersonKey(home, second.raw, undefined)).toMatchObject({ ok: false, status: 403 });
    expect(enrollPersonKey(home, second.raw, sign(null, Buffer.from("enroll\nnope"), first.privateKey).toString("base64"))).toMatchObject({ ok: false, status: 403 });
    const proof = sign(null, Buffer.from(`enroll\n${second.raw}`), first.privateKey).toString("base64");
    expect(enrollPersonKey(home, second.raw, proof)).toEqual({ ok: true, replaced: true });
    expect(readFileSync(personKeyPath(home), "utf8").trim()).toBe(second.raw);
  });

  test("the public key file is private to the owner, and a malformed key is refused", () => {
    expect(enrollPersonKey(home, "AAAA", undefined)).toMatchObject({ ok: false, status: 400 });
    enrollPersonKey(home, newKey().raw, undefined);
    expect(statSync(personKeyPath(home)).mode & 0o777).toBe(0o600);
  });

  test("the route: the app enrols with the mark, an agent cannot, and GET never returns the key", async () => {
    const k = newKey();
    const agent = await route(createPersonKeyRoutes, request("/api/person-key", "POST", { "x-daemon-token": AGENT_TOKEN }, { publicKey: k.raw }));
    expect(agent.status).toBe(403);
    const ok = await route(createPersonKeyRoutes, request("/api/person-key", "POST", INTERFACE, { publicKey: k.raw }));
    expect(ok.status).toBe(200);
    const got = await route(createPersonKeyRoutes, request("/api/person-key", "GET"));
    expect(await got.json()).toEqual({ enrolled: true });
  });
});

describe("a reserved action: letting a session move chats", () => {
  const grant = (headers: Record<string, string>) =>
    route(createChatMoveRoutes, request("/api/sessions/topic%3Acoord/move-grant", "PUT", headers, { granted: true }));

  test("with a key enrolled, the interface mark alone gets 403; the signed request passes", async () => {
    const k = newKey();
    enrollPersonKey(home, k.raw, undefined);
    const bare = await grant(INTERFACE);
    expect(bare.status).toBe(403);
    expect(((await bare.json()) as { code: string }).code).toBe("grant_forbidden");
    const signed = await grant({ ...INTERFACE, ...signHeader(k.privateKey, "PUT", "/api/sessions/topic%3Acoord/move-grant") });
    expect(signed.status).toBe(200);
  });

  test("an agent that holds the daemon token and the mark, and even a signature copied from another path, stays out", async () => {
    const k = newKey();
    enrollPersonKey(home, k.raw, undefined);
    const withToken = await grant({ ...INTERFACE, "x-daemon-token": AGENT_TOKEN, ...signHeader(k.privateKey, "PUT", "/api/sessions/topic%3Acoord/move-grant") });
    expect(withToken.status).toBe(403);
    const otherPath = await grant({ ...INTERFACE, ...signHeader(k.privateKey, "PUT", "/api/other") });
    expect(otherPath.status).toBe(403);
  });
});
