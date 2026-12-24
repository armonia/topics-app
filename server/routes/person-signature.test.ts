/**
 * Who counts as the person for the controls over the agents (card 023cba88): the
 * interface mark is a header any process can write, so once the app has
 * registered its key a reserved action needs the app's signature (v2: method,
 * path with query, body digest, time, nonce used once), or a channel an agent
 * does not hold: the server's own calls and the phone's passkey.
 *
 * @covers PERSON-SIG-01
 * @covers PERSON-SIG-02
 * @covers PERSON-SIG-03
 * @covers PERSON-SIG-04
 * @covers PERSON-SIG-05
 * @covers PERSON-SIG-11
 * @covers PERSON-GESTURE-01
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { internalRequest } from "../lib/abort-cause";
import { hashToken } from "../lib/device-auth";
import { enrollPersonKey, isVerifiedPerson } from "../lib/person-signature";
import { resetPersonKeyCodeForTests, sendPersonKeyCode } from "../lib/person-key-code";
import { adminPromptInstaller, adminPromptText, keyFingerprint, onPersonKeyChange, setRootAnchorForTests, setRootInstallerForTests, trustFileOwnerForTests } from "../lib/person-key-store";
import { approvePersonKey, resetPersonKeyApprovalForTests } from "../lib/person-key-approval";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, newKey, newSecureEnclaveKey, personRequest, replaceProof, signatureHeader, type SignOptions } from "../lib/person-signature-test-support";
import { topicsHome } from "../services/daemon-state";
import { createPersonKeyRoutes } from "./person-key";
import type { AppContext } from "../types";

const DAEMON_TOKEN = { "x-daemon-token": "d".repeat(64) };
const MIGRATIONS = ["080-devices.sql", "082-task-shares.sql", "083-grants.sql", "084-people-orgs.sql"];
let db: Database;

/** The real device schema, with an owner person and a guest person to pair devices under. */
function deviceDb(): Database {
  const d = new Database(":memory:");
  d.run("CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT, session_key TEXT)");
  d.run("CREATE TABLE tasks (id TEXT PRIMARY KEY)");
  for (const m of MIGRATIONS) d.run(readFileSync(join(import.meta.dir, "..", "db", "migrations", m), "utf8"));
  for (const p of ["owner-person", "guest-person"]) {
    d.query("INSERT INTO people (id, display_name, created_at, revoked_at, origin, rev, updated_at) VALUES (?,?,?,?,?,?,?)").run(p, p, 1, null, "local", 1, 1);
  }
  d.query("INSERT INTO installation_owners (person_id, added_at, is_default) VALUES ('owner-person', 1, 0)").run();
  d.run("CREATE TABLE screen_devices (device_id TEXT PRIMARY KEY)");
  d.run("CREATE TABLE node_devices (device_id TEXT PRIMARY KEY)");
  return d;
}

/** A device row with its cookie token; `person` decides owner or guest, the options the other roles. */
function pair(token: string, person: string, opts: { revoked?: boolean; screen?: boolean; node?: boolean } = {}): { cookie: string } {
  const id = `dev-${token}`;
  db.query("INSERT INTO devices (id, name, token_hash, created_at, role, revoked_at, person_id) VALUES (?,?,?,?,?,?,?)")
    .run(id, id, hashToken(token), 1, "owner", opts.revoked ? 2 : null, person);
  if (opts.screen) db.query("INSERT INTO screen_devices (device_id) VALUES (?)").run(id);
  if (opts.node) db.query("INSERT INTO node_devices (device_id) VALUES (?)").run(id);
  return { cookie: `topics_device=${token}` };
}

const verified = (req: Request) => isVerifiedPerson(req, db);

beforeEach(() => { db = deviceDb(); clearTestKey(); });
afterEach(() => { clearTestKey(); delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE; onPersonKeyChange(null); });

describe("PERSON-SIG-01: no key registered", () => {
  test("the interface mark alone passes; an agent credential or no mark never does", async () => {
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(true);
    expect(await verified(await personRequest("PUT", "/x"))).toBe(false);
    expect(await verified(await personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, ...DAEMON_TOKEN } }))).toBe(false);
  });

  test("TOPICS_REQUIRE_PERSON_SIGNATURE=1 closes the compat door", async () => {
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(false);
  });
});

describe("PERSON-SIG-02: a key registered, the signature covers the whole request", () => {
  test("the mark alone fails, the app's signature passes, and the verdict is the same on a second look", async () => {
    const k = await enrollTestKey();
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(false);
    const signed = await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: k.privateKey, body: { a: 1 } });
    expect(await verified(signed)).toBe(true);
    // The nonce is spent by the first look: a route that asks twice must not turn into a refusal.
    expect(await verified(signed)).toBe(true);
  });

  test("a signature made for another body, method, path or query is refused", async () => {
    const k = await enrollTestKey();
    const forged = (signOpts: SignOptions, target = "/x", method = "PUT") =>
      personRequest(method, target, { headers: INTERFACE_MARK, key: k.privateKey, body: { amount: 1 }, sign: signOpts }).then(verified);
    expect(await forged({ signedBody: JSON.stringify({ amount: 2 }) })).toBe(false);
    expect(await forged({ signedMethod: "POST" })).toBe(false);
    expect(await forged({ signedTarget: "/y" })).toBe(false);
    // The query: signed for `/x?a=1`, sent as `/x?a=2`, and the other way round.
    expect(await forged({ signedTarget: "/x?a=1" }, "/x?a=2")).toBe(false);
    expect(await forged({ signedTarget: "/x" }, "/x?a=2")).toBe(false);
    expect(await forged({}, "/x?a=2")).toBe(true);
  });

  test("a signature outside the 60 s window, in either direction, is refused", async () => {
    const k = await enrollTestKey();
    const at = (ts: number) => personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: k.privateKey, sign: { ts } }).then(verified);
    expect(await at(Date.now() - 61_000)).toBe(false);
    expect(await at(Date.now() + 61_000)).toBe(false);
    expect(await at(Date.now() - 50_000)).toBe(true);
  });

  test("a nonce is usable once: the same signed request twice is refused the second time", async () => {
    const k = await enrollTestKey();
    const header = signatureHeader(k.privateKey, "PUT", "/x", "");
    const send = () => personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, ...header } }).then(verified);
    expect(await send()).toBe(true);
    expect(await send()).toBe(false);
  });

  test("a refused signature does not spend its nonce", async () => {
    const k = await enrollTestKey();
    const nonce = "ab".repeat(16);
    const bad = await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: k.privateKey, sign: { nonce, signedTarget: "/other" } });
    expect(await verified(bad)).toBe(false);
    const good = await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: k.privateKey, sign: { nonce } });
    expect(await verified(good)).toBe(true);
  });

  test("a key of another app, and malformed headers, are refused", async () => {
    await enrollTestKey();
    const stranger = newKey();
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: stranger.privateKey }))).toBe(false);
    for (const garbage of ["garbage", "1.2", `${Date.now()}.nothex.AAAA`, `${Date.now()}.${"ab".repeat(16)}.`]) {
      expect(await verified(await personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, "X-Topics-Person-Signature": garbage } }))).toBe(false);
    }
  });

  test("an agent with the daemon token and the mark stays out even carrying a signature copied from the app", async () => {
    const k = await enrollTestKey();
    const header = signatureHeader(k.privateKey, "PUT", "/x", "");
    expect(await verified(await personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, ...DAEMON_TOKEN, ...header } }))).toBe(false);
    // The copy sent with no credential passes once (it is the app's own request), then its nonce is spent.
    expect(await verified(await personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, ...header } }))).toBe(true);
    expect(await verified(await personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, ...header } }))).toBe(false);
  });
});

describe("PERSON-SIG-03: the server's own calls count as the person, a paired device's cookie does not", () => {
  test("the server's own request with the mark (the digest's replies) passes under a key; without the mark it does not", async () => {
    await enrollTestKey();
    const url = new URL("http://localhost/x");
    expect(await verified(internalRequest(url, { method: "POST", headers: INTERFACE_MARK }))).toBe(true);
    expect(await verified(internalRequest(url, { method: "POST" }))).toBe(false);
    expect(await verified(internalRequest(url, { method: "POST", headers: { ...INTERFACE_MARK, ...DAEMON_TOKEN } }))).toBe(false);
  });

  test("a device cookie is not the person, even the owner's and even from a row written by hand (off macOS)", async () => {
    await enrollTestKey();
    const at = (cookie: string) => personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, cookie } }).then(verified);
    expect(await at(pair("owner-phone", "owner-person").cookie)).toBe(false);
    expect(await at(pair("guest-phone", "guest-person").cookie)).toBe(false);
    expect(await at("topics_device=never-paired")).toBe(false);
  });

  test("a paired owner's device that carries an agent credential is an agent", async () => {
    await enrollTestKey();
    const { cookie } = pair("owner-phone", "owner-person");
    expect(await verified(await personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, ...DAEMON_TOKEN, cookie } }))).toBe(false);
  });

  test("a request with no mark and no credential is not the person, even from a paired owner's device", async () => {
    await enrollTestKey();
    const { cookie } = pair("owner-phone", "owner-person");
    expect(await verified(await personRequest("PUT", "/x", { headers: { cookie } }))).toBe(false);
  });
});

/** The first key of a test: the server sends a code on a fake channel (the owner's phone) and it comes back. */
async function firstKeyByCode(key: { raw: string }) {
  const saved = process.env.TOPICS_PERSON_KEY_CODE_COMMAND;
  const dir = mkdtempSync(join(tmpdir(), "person-code-"));
  const inbox = join(dir, "code");
  process.env.TOPICS_PERSON_KEY_CODE_COMMAND = `cat > ${inbox}`;
  resetPersonKeyCodeForTests();
  try {
    const sent = await sendPersonKeyCode();
    if (!sent.ok) throw new Error(sent.error);
    return await enrollPersonKey(topicsHome(), key.raw, undefined, readFileSync(inbox, "utf8"));
  } finally {
    if (saved === undefined) delete process.env.TOPICS_PERSON_KEY_CODE_COMMAND; else process.env.TOPICS_PERSON_KEY_CODE_COMMAND = saved;
    resetPersonKeyCodeForTests();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("PERSON-SIG-04: registering the key off macOS (the file store)", () => {
  test.skipIf(process.platform === "win32")("the first key wins; a different one needs the current key's signature; the file is the owner's alone", async () => {
    const first = newKey(), second = newKey();
    expect(await firstKeyByCode(first)).toEqual({ ok: true, replaced: false });
    expect(await enrollPersonKey(topicsHome(), second.raw, undefined)).toMatchObject({ ok: false, status: 403 });
    expect(await enrollPersonKey(topicsHome(), second.raw, replaceProof(first.privateKey, "nope"))).toMatchObject({ ok: false, status: 403 });
    const proof = replaceProof(first.privateKey, second.raw);
    expect(await enrollPersonKey(topicsHome(), second.raw, proof)).toEqual({ ok: true, replaced: true });
    const path = join(topicsHome(), "person-key.pub");
    expect(readFileSync(path, "utf8").trim()).toBe(second.raw);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await enrollPersonKey(topicsHome(), "AAAA", undefined)).toMatchObject({ ok: false, status: 400 });
  });

  test.skipIf(process.platform === "win32")("the route: GET gives the fingerprint and never the key; an agent cannot register; every change is broadcast", async () => {
    const sent: unknown[] = [];
    const ctx = {
      db,
      json: (data: unknown, status = 200) => Response.json(data, { status }),
      readJSON: async (req: Request) => req.json(),
      broadcastToAll: (m: unknown) => { sent.push(m); },
    } as unknown as AppContext;
    // What earlier tests left as "last seen" is not this process's news: look once before listening.
    await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }));
    const route = createPersonKeyRoutes(ctx);
    const call = async (method: string, headers: Record<string, string>, body?: unknown) => {
      const req = await personRequest(method, "/api/person-key", { headers, body });
      return route(req, new URL(req.url), "/api/person-key", method) as Promise<Response>;
    };
    const k = newKey();
    // The first look at a boot only records: nothing changed that this process knows of.
    expect(await (await call("GET", {})).json()).toEqual({ enrolled: false, fingerprint: null, codeChannel: false, accepted: false });
    // `accepted` is the reserved routes' own verdict on this caller: the person's mark, never an agent's.
    const accepted = async (headers: Record<string, string>) => ((await (await call("GET", headers)).json()) as { accepted: boolean }).accepted;
    expect(await accepted(INTERFACE_MARK)).toBe(true);
    expect(await accepted({ ...INTERFACE_MARK, ...DAEMON_TOKEN })).toBe(false);
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    expect(await accepted(INTERFACE_MARK)).toBe(false);
    delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
    expect((await call("POST", DAEMON_TOKEN, { publicKey: k.raw })).status).toBe(403);
    expect((await call("POST", INTERFACE_MARK, { publicKey: k.raw })).status).toBe(403);
    expect((await firstKeyByCode(k)).ok).toBe(true);
    const got = await (await call("GET", {})).json() as { enrolled: boolean; fingerprint: string };
    expect(got.enrolled).toBe(true);
    expect(await accepted(INTERFACE_MARK)).toBe(false);
    expect(got.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(got)).not.toContain(k.raw);
    expect(sent).toEqual([{ type: "person-key:changed", from: null, to: got.fingerprint }]);
    // A key that disappears from under the server is seen on the next read.
    clearTestKey();
    expect(await (await call("GET", {})).json()).toEqual({ enrolled: false, fingerprint: null, codeChannel: false, accepted: false });
    expect(sent.at(-1)).toEqual({ type: "person-key:changed", from: got.fingerprint, to: null });
  });
});

describe("PERSON-SIG-05: the Secure Enclave key, and a process of the same user without the gesture", () => {
  const savedCommand = process.env.TOPICS_PERSON_KEY_CODE_COMMAND;
  let dir = "";
  /** Gives the server a channel that appends what it receives (the code) to a file the test reads: the owner's phone. */
  function phone(): () => string {
    dir = mkdtempSync(join(tmpdir(), "phone-"));
    const inbox = join(dir, "inbox");
    const script = join(dir, "deliver.js");
    writeFileSync(script, `require("node:fs").appendFileSync(${JSON.stringify(inbox)}, require("node:fs").readFileSync(0, "utf8"));`);
    process.env.TOPICS_PERSON_KEY_CODE_COMMAND = `"${process.execPath}" "${script}"`;
    return () => { try { return readFileSync(inbox, "utf8").slice(-6); } catch { return ""; } };
  }
  const routeCall = async (method: string, target: string, headers: Record<string, string>, body?: unknown) => {
    const ctx = { db, json: (d: unknown, s = 200) => Response.json(d, { status: s }), readJSON: async (r: Request) => r.json() } as unknown as AppContext;
    const req = await personRequest(method, target, { headers, body });
    return createPersonKeyRoutes(ctx)(req, new URL(req.url), new URL(req.url).pathname, method) as Promise<Response>;
  };
  beforeEach(() => { resetPersonKeyCodeForTests(); });
  afterEach(() => {
    if (savedCommand === undefined) delete process.env.TOPICS_PERSON_KEY_CODE_COMMAND; else process.env.TOPICS_PERSON_KEY_CODE_COMMAND = savedCommand;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("a P-256 signature (what the Secure Enclave makes) passes, another key's signature does not", async () => {
    const se = await enrollTestKey(newSecureEnclaveKey());
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: se.privateKey }))).toBe(true);
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: newSecureEnclaveKey().privateKey }))).toBe(false);
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(false);
  });

  test("off the root anchor, the interface mark alone never registers the first key: no code, no key, no signature", async () => {
    setRootAnchorForTests(null); // Linux and Windows: no root-owned file, no administrator prompt
    delete process.env.TOPICS_PERSON_KEY_CODE_COMMAND;
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    clearTestKey();
    const mine = newSecureEnclaveKey(); // the local process's own key
    try {
      const res = await routeCall("POST", "/api/person-key", INTERFACE_MARK, { publicKey: mine.raw });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toContain("TOPICS_PERSON_KEY_CODE_COMMAND");
      expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: mine.privateKey }))).toBe(false);
    } finally { setRootAnchorForTests(undefined); clearTestKey(); }
  });

  test("off the root anchor, a missing key opens the door unless the requirement is set", async () => {
    await enrollTestKey(newSecureEnclaveKey());
    clearTestKey();
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(true);
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(false);
  });

  test("a process of the same user cannot replace the public key: no signature, a wrong signature, a guessed code", async () => {
    const se = await enrollTestKey(newSecureEnclaveKey());
    const read = phone();
    const mine = newSecureEnclaveKey(); // the agent's own software key
    const home = topicsHome();
    expect((await enrollPersonKey(home, mine.raw, undefined)).ok).toBe(false);
    expect((await enrollPersonKey(home, mine.raw, replaceProof(mine.privateKey, mine.raw))).ok).toBe(false);
    expect((await enrollPersonKey(home, mine.raw, undefined, "000000")).ok).toBe(false);
    expect(read()).toBe(""); // nothing was ever sent, so no code exists to guess
    // Through the route too, with the interface mark an agent can write.
    expect((await routeCall("POST", "/api/person-key", INTERFACE_MARK, { publicKey: mine.raw })).status).toBe(403);
    // The agent cannot sign as the person either: it lacks the private half.
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: mine.privateKey }))).toBe(false);
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: se.privateKey }))).toBe(true);
  });

  test.skipIf(process.platform === "win32")("the person replaces the key with the old key's signature, or with the code from the phone, once", async () => {
    const old = await enrollTestKey(newSecureEnclaveKey());
    const read = phone();
    const next = newSecureEnclaveKey();
    const home = topicsHome();
    const proof = replaceProof(old.privateKey, next.raw);
    expect(await enrollPersonKey(home, next.raw, proof)).toEqual({ ok: true, replaced: true });
    // Key lost: the code is the way, and it works once.
    const lostFor = newSecureEnclaveKey();
    expect((await routeCall("POST", "/api/person-key/code", INTERFACE_MARK)).status).toBe(202);
    const code = read();
    expect(code).toMatch(/^\d{6}$/);
    expect((await routeCall("POST", "/api/person-key/code", INTERFACE_MARK)).status).toBe(429);
    expect((await enrollPersonKey(home, lostFor.raw, undefined, code)).ok).toBe(true);
    expect((await enrollPersonKey(home, newSecureEnclaveKey().raw, undefined, code)).ok).toBe(false);
  });

  test.skipIf(process.platform === "win32")("with a channel configured the first key needs the code; with none, a code can never be valid", async () => {
    const read = phone();
    const first = newSecureEnclaveKey();
    expect((await enrollPersonKey(topicsHome(), first.raw, undefined)).ok).toBe(false);
    await routeCall("POST", "/api/person-key/code", INTERFACE_MARK);
    expect((await enrollPersonKey(topicsHome(), first.raw, undefined, read())).ok).toBe(true);
    delete process.env.TOPICS_PERSON_KEY_CODE_COMMAND;
    expect((await routeCall("POST", "/api/person-key/code", INTERFACE_MARK)).status).toBe(501);
    expect((await enrollPersonKey(topicsHome(), newSecureEnclaveKey().raw, undefined, "123456")).ok).toBe(false);
  });

  test.skipIf(process.platform === "win32")("five wrong codes void the code", async () => {
    await enrollTestKey(newSecureEnclaveKey());
    const read = phone();
    await routeCall("POST", "/api/person-key/code", INTERFACE_MARK);
    const right = read();
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect((await enrollPersonKey(topicsHome(), newSecureEnclaveKey().raw, undefined, wrong)).ok).toBe(false);
    expect((await enrollPersonKey(topicsHome(), newSecureEnclaveKey().raw, undefined, right)).ok).toBe(false);
  });
});

// The phone's passkey, as the PWA uses it.
const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const sha = (d: string | Uint8Array) => createHash("sha256").update(d).digest();
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const passkeyPublicKey = b64u(publicKey.export({ type: "spki", format: "der" }));
const credentialId = b64u(Buffer.from("credential-one"));
const rpId = "phone.example.test";
const entry = `${credentialId}:${passkeyPublicKey}:${rpId}`;
/** What the PWA sends: the assertion over exactly this request. */
function assertion(target: string, opts: { flags?: number; challengeFor?: string; ts?: number; nonce?: string; origin?: string; method?: string; body?: unknown } = {}): Record<string, string> {
  const ts = String(opts.ts ?? Date.now());
  const nonce = opts.nonce ?? randomBytes(16).toString("hex");
  const bodyText = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const payload = `v2\n${opts.method ?? "PUT"}\n${opts.challengeFor ?? target}\n${sha(bodyText).toString("hex")}\n${ts}\n${nonce}`;
  const authData = Buffer.concat([sha(rpId), Buffer.from([opts.flags ?? 0x05]), Buffer.alloc(4)]);
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: b64u(sha(payload)), origin: opts.origin ?? `https://${rpId}` }));
  const signature = sign("sha256", Buffer.concat([authData, sha(clientData)]), privateKey);
  return { "X-Topics-Passkey": [ts, nonce, credentialId, b64u(authData), b64u(clientData), b64u(signature)].join(".") };
}

describe("PERSON-SIG-11: the public key is anchored in a file only root can write, and the phone approves it", () => {
  let dir = "";
  let anchor = "";
  let installed: string[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const savedRequire = process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
  const mark = async (key?: KeyObject) => verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key }));
  const call = async (path: string, headers: Record<string, string>, body: unknown) => {
    const ctx = { db, json: (d: unknown, s = 200) => Response.json(d, { status: s }), readJSON: async (r: Request) => r.json(), broadcastToAll: (m: Record<string, unknown>) => sent.push(m) } as unknown as AppContext;
    const req = await personRequest("POST", path, { headers, body });
    return createPersonKeyRoutes(ctx)(req, new URL(req.url), path, "POST") as Promise<Response>;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anchor-"));
    anchor = join(dir, "person-key.pub");
    setRootAnchorForTests(anchor);
    trustFileOwnerForTests(null); // the real rule: the owner must be root, and a test does not run as root
    installed = [];
    sent.length = 0;
    resetPersonKeyApprovalForTests();
    setRootInstallerForTests(async () => { throw new Error("the person did not confirm"); });
  });
  afterEach(() => {
    setRootAnchorForTests(undefined);
    if (savedRequire === undefined) delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE; else process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = savedRequire;
    delete process.env.TOPICS_PERSON_COMPAT;
    delete process.env.TOPICS_PERSON_KEY_CODE_COMMAND;
    trustFileOwnerForTests(null);
    setRootInstallerForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });
  /** The person confirms the administrator prompt: the file lands, owned by whoever runs the test, which the test trusts. */
  const personConfirmsPrompt = () => {
    trustFileOwnerForTests(process.getuid?.() ?? 0);
    chmodSync(dir, 0o755);
    setRootInstallerForTests(async (path, raw) => { installed.push(raw); writeFileSync(path, `${raw}\n`, { mode: 0o644 }); });
  };

  test("a process of the user writes its own P-256 key at the anchor path and signs: refused", async () => {
    const mine = newSecureEnclaveKey();
    writeFileSync(anchor, `${mine.raw}\n`, { mode: 0o644 }); // owned by the user running the test, not by root
    expect(await mark(mine.privateKey)).toBe(false);
    expect(await mark()).toBe(false);
  });

  test("the same with a 32-byte Ed25519 key: refused, even where the file would be trusted", async () => {
    const mine = newKey();
    writeFileSync(anchor, `${mine.raw}\n`, { mode: 0o644 });
    trustFileOwnerForTests(process.getuid?.() ?? 0);
    expect(await mark(mine.privateKey)).toBe(false);
  });

  test("the environment cannot open the door or move the anchor: no key still refuses", async () => {
    process.env.TOPICS_PERSON_COMPAT = "1";
    process.env.TOPICS_PERSON_KEY_ROOT_FILE = "off";
    delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
    expect(await mark()).toBe(false);
    delete process.env.TOPICS_PERSON_KEY_ROOT_FILE;
  });

  /** A passkey already registered, as the administrator prompt left it. */
  const phonePasskey = () => {
    trustFileOwnerForTests(process.getuid?.() ?? 0);
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "person-passkeys"), `${entry}\n`, { mode: 0o644 });
  };
  const approve = (fingerprint: string) => call("/api/person-key/approve", { ...INTERFACE_MARK, ...assertion("/api/person-key/approve", { method: "POST", body: { fingerprint } }) }, { fingerprint });
  const passkeyBody = () => ({ credentialId, publicKey: passkeyPublicKey, clientDataJSON: b64u(Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: "x", origin: `https://${rpId}` }))) });

  test("a device row written by hand approves no key and registers no passkey: 403, and the administrator prompt never opens", async () => {
    let prompts = 0;
    setRootInstallerForTests(async () => { prompts++; });
    const forged = { ...INTERFACE_MARK, cookie: pair("forged-row", "owner-person").cookie };
    const fingerprint = keyFingerprint(newSecureEnclaveKey().raw);
    expect((await call("/api/person-key/approve", forged, { fingerprint })).status).toBe(403);
    expect((await call("/api/person-passkey", forged, passkeyBody())).status).toBe(403);
    expect((await call("/api/person-passkey/approve", forged, { fingerprint })).status).toBe(403);
    expect(prompts).toBe(0);
  });

  test("a prompt that ends without the file is never «done»: the answer says nothing was written", async () => {
    personConfirmsPrompt();
    setRootInstallerForTests(async () => {}); // confirmed, then cut before the rename
    const res = await call("/api/person-key", INTERFACE_MARK, { publicKey: newSecureEnclaveKey().raw });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("was not written");
    expect(existsSync(anchor)).toBe(false);
  });

  test("with no passkey nobody could approve: the first key goes to the administrator prompt, refused is 409", async () => {
    const mine = newSecureEnclaveKey();
    expect((await call("/api/person-key", INTERFACE_MARK, { publicKey: mine.raw })).status).toBe(409);
    expect(existsSync(anchor)).toBe(false);
    personConfirmsPrompt();
    expect((await call("/api/person-key", INTERFACE_MARK, { publicKey: mine.raw })).status).toBe(200);
    expect(installed).toEqual([mine.raw]);
    expect(sent.filter((m) => m.type === "person-key:enroll-requested")).toEqual([]);
  });

  test("a paired phone asks, the Mac approves that fingerprint with its key, then the administrator prompt installs the passkey", async () => {
    const mac = newSecureEnclaveKey();
    personConfirmsPrompt();
    expect((await enrollPersonKey(topicsHome(), mac.raw, undefined)).ok).toBe(true);
    const phone = { ...INTERFACE_MARK, cookie: pair("real-phone", "owner-person").cookie };
    const asked = await call("/api/person-passkey", phone, passkeyBody());
    expect(asked.status).toBe(403);
    const { code, fingerprint } = (await asked.json()) as { code: string; fingerprint: string };
    expect(code).toBe("awaiting_approval");
    expect(sent.at(-1)).toEqual({ type: "person-key:enroll-requested", fingerprint, kind: "passkey" });
    // The same fingerprint approved as a key of the Mac opens nothing for a passkey.
    approvePersonKey(fingerprint);
    expect((await call("/api/person-passkey", phone, passkeyBody())).status).toBe(403);
    const signed = signatureHeader(mac.privateKey, "POST", "/api/person-passkey/approve", JSON.stringify({ fingerprint }));
    expect((await call("/api/person-passkey/approve", { ...INTERFACE_MARK, ...signed }, { fingerprint })).status).toBe(200);
    expect(existsSync(join(dir, "person-passkeys"))).toBe(false);
    expect((await call("/api/person-passkey", phone, passkeyBody())).status).toBe(200);
    expect(await verified(await personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, ...assertion("/x") } }))).toBe(true);
  });

  test("an agent posts its own key: nothing is installed, the phone is asked for THAT fingerprint, and another approval does not cover it", async () => {
    phonePasskey();
    const mine = newSecureEnclaveKey();
    const refused = await call("/api/person-key", INTERFACE_MARK, { publicKey: mine.raw });
    expect(refused.status).toBe(403);
    expect(existsSync(anchor)).toBe(false);
    expect(sent.filter((m) => m.type === "person-key:enroll-requested")).toEqual([{ type: "person-key:enroll-requested", fingerprint: keyFingerprint(mine.raw) }]);
    // A code from a channel the agent configured is no way in on this system.
    process.env.TOPICS_PERSON_KEY_CODE_COMMAND = "cat";
    expect((await call("/api/person-key/code", INTERFACE_MARK, {})).status).toBe(501);
    // The phone approves another key: still not this one.
    personConfirmsPrompt();
    approvePersonKey(keyFingerprint(newSecureEnclaveKey().raw));
    expect((await enrollPersonKey(topicsHome(), mine.raw, undefined)).ok).toBe(false);
    expect(installed).toEqual([]);
  });

  test("only a passkey approves a key: the mark alone and a phone's cookie do not", async () => {
    phonePasskey();
    const fingerprint = keyFingerprint(newSecureEnclaveKey().raw);
    expect((await call("/api/person-key/approve", INTERFACE_MARK, { fingerprint })).status).toBe(403);
    expect((await call("/api/person-key/approve", { ...INTERFACE_MARK, cookie: pair("owner-phone", "owner-person").cookie }, { fingerprint })).status).toBe(403);
    expect((await approve(fingerprint)).status).toBe(200);
  });

  test("the phone approves, the person confirms the prompt: the key is installed once and its signatures pass", async () => {
    const mine = newSecureEnclaveKey();
    personConfirmsPrompt();
    phonePasskey();
    personConfirmsPrompt();
    await approve(keyFingerprint(mine.raw));
    expect(await enrollPersonKey(topicsHome(), mine.raw, undefined)).toEqual({ ok: true, replaced: false });
    expect(installed).toEqual([mine.raw]);
    expect(await mark(mine.privateKey)).toBe(true);
    expect(await mark(newSecureEnclaveKey().privateKey)).toBe(false);
    // The approval was spent: the same key again, replaced by another, needs a new one.
    const next = newSecureEnclaveKey();
    expect((await enrollPersonKey(topicsHome(), next.raw, undefined)).ok).toBe(false);
  });

  test("without the person at the administrator prompt an approved key is still not installed", async () => {
    const mine = newSecureEnclaveKey();
    phonePasskey();
    setRootInstallerForTests(async () => { throw new Error("the person did not confirm"); });
    approvePersonKey(keyFingerprint(mine.raw));
    expect((await enrollPersonKey(topicsHome(), mine.raw, undefined)).ok).toBe(false);
    expect(existsSync(anchor)).toBe(false);
    expect((await enrollPersonKey(topicsHome(), newKey().raw, undefined)).ok).toBe(false); // Ed25519 never accepted here
  });

  test("the old key's replace signature carries a time and a nonce: a replay or a stale one is refused", async () => {
    const old = newSecureEnclaveKey();
    phonePasskey(); // with a passkey registered, only a proof or its approval replaces the key
    personConfirmsPrompt();
    writeFileSync(anchor, `${old.raw}\n`, { mode: 0o644 });
    const next = newSecureEnclaveKey();
    const stale = replaceProof(old.privateKey, next.raw, { ts: Date.now() - 10 * 60_000 });
    expect((await enrollPersonKey(topicsHome(), next.raw, stale)).ok).toBe(false);
    const fresh = replaceProof(old.privateKey, next.raw);
    expect((await enrollPersonKey(topicsHome(), next.raw, fresh)).ok).toBe(true);
    const third = newSecureEnclaveKey();
    expect((await enrollPersonKey(topicsHome(), third.raw, fresh)).ok).toBe(false); // the same proof, replayed
    expect((await enrollPersonKey(topicsHome(), third.raw, replaceProof(next.privateKey, third.raw, { nonce: fresh.split(".")[1] }))).ok).toBe(false);
  });

  test("a file group- or world-writable, or in a folder anyone can write, is not trusted", async () => {
    const key = newSecureEnclaveKey();
    trustFileOwnerForTests(process.getuid?.() ?? 0);
    writeFileSync(anchor, `${key.raw}\n`, { mode: 0o644 });
    chmodSync(dir, 0o755);
    expect(await mark(key.privateKey)).toBe(true);
    chmodSync(anchor, 0o666);
    expect(await mark(key.privateKey)).toBe(false);
    chmodSync(anchor, 0o644);
    chmodSync(dir, 0o777);
    expect(await mark(key.privateKey)).toBe(false);
  });
});

// @covers PERSON-SIG-11
describe("administrator prompt text", () => {
  test("names the fingerprint of the key being registered", () => {
    const raw = Buffer.alloc(64, 7).toString("base64");
    expect(adminPromptText(raw)).toContain(keyFingerprint(raw));
  });
});

// @covers PERSON-SIG-12
describe("PERSON-SIG-12: the phone signs with a passkey kept in a root-owned file", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "passkey-"));
    setRootAnchorForTests(join(dir, "person-key.pub"));
    trustFileOwnerForTests(null);
    setRootInstallerForTests(async () => { throw new Error("the person did not confirm"); });
  });
  afterEach(() => {
    setRootAnchorForTests(undefined);
    trustFileOwnerForTests(null);
    setRootInstallerForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });
  /** The passkey file as the administrator prompt leaves it: owned by the trusted owner, closed to the others. */
  const installPasskeyFile = (content = entry) => {
    trustFileOwnerForTests(process.getuid?.() ?? 0);
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "person-passkeys"), `${content}\n`, { mode: 0o644 });
  };
  const at = async (headers: Record<string, string>, target = "/x") => verified(await personRequest("PUT", target, { headers: { ...INTERFACE_MARK, ...headers } }));

  test("a paired phone's cookie alone no longer opens a reserved action behind the root anchor", async () => {
    const phone = pair("phone-12", "owner-person");
    expect(await at({ cookie: phone.cookie })).toBe(false);
  });

  test("a valid assertion passes, once; another path, a missing user verification, a stale time or another origin do not", async () => {
    installPasskeyFile();
    const ok = assertion("/x");
    expect(await at(ok)).toBe(true);
    expect(await at(ok)).toBe(false);
    expect(await at(assertion("/y"))).toBe(false);
    expect(await at(assertion("/x", { challengeFor: "/y" }))).toBe(false);
    expect(await at(assertion("/x", { flags: 0x01 }))).toBe(false);
    expect(await at(assertion("/x", { ts: Date.now() - 61_000 }))).toBe(false);
    expect(await at(assertion("/x", { origin: "https://evil.example.test" }))).toBe(false);
  });

  test("a passkey file written by a process of the user is ignored", async () => {
    installPasskeyFile();
    trustFileOwnerForTests(null); // the file is now owned by someone who is not root
    expect(await at(assertion("/x"))).toBe(false);
  });

  describe("registering a passkey from the paired phone", () => {
    const register = async (headers: Record<string, string>) => {
      const ctx = { db, json: (d: unknown, s = 200) => Response.json(d, { status: s }), readJSON: async (r: Request) => r.json() } as unknown as AppContext;
      const clientDataJSON = b64u(Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: "x", origin: `https://${rpId}` })));
      const req = await personRequest("POST", "/api/person-passkey", { headers: { ...INTERFACE_MARK, ...headers }, body: { credentialId, publicKey: passkeyPublicKey, clientDataJSON } });
      return createPersonKeyRoutes(ctx)(req, new URL(req.url), "/api/person-passkey", "POST") as Promise<Response>;
    };
    test("an agent, or a cookie that is not a paired owner's, gets 403 and nothing is installed", async () => {
      expect((await register(DAEMON_TOKEN)).status).toBe(403);
      expect((await register({})).status).toBe(403);
      expect(existsSync(join(dir, "person-passkeys"))).toBe(false);
    });
    /** The phone asks, and the Mac's approval of what it asked for is in. */
    const approved = async (token: string) => {
      const headers = { cookie: pair(token, "owner-person").cookie };
      const { fingerprint } = (await (await register(headers)).json()) as { fingerprint: string };
      approvePersonKey(`passkey:${fingerprint}`);
      return headers;
    };
    test("without the person's confirmation on the Mac the passkey is not registered", async () => {
      expect((await register(await approved("phone-reg"))).status).toBe(403);
      expect(existsSync(join(dir, "person-passkeys"))).toBe(false);
    });
    test("with the confirmation the file lands and the passkey signs", async () => {
      trustFileOwnerForTests(process.getuid?.() ?? 0);
      chmodSync(dir, 0o755);
      setRootInstallerForTests(async (path, content) => { writeFileSync(path, `${content}\n`, { mode: 0o644 }); });
      expect((await register(await approved("phone-ok"))).status).toBe(200);
      expect(await at(assertion("/x"))).toBe(true);
    });
  });
});

test("the administrator prompt has no time limit, clears what a cut attempt left, and is opened once at a time", async () => {
  const spawned: Array<{ cmd: string[]; timeout?: number }> = [];
  let answer = (_code: number) => {};
  const install = adminPromptInstaller((options) => {
    spawned.push(options);
    return { exited: new Promise<number>((resolve) => { answer = resolve; }) };
  }, "darwin");
  const first = install("/tmp/anchor/person-key.pub", "abc=");
  await expect(install("/tmp/anchor/person-key.pub", "abc=")).rejects.toThrow("already open");
  answer(0);
  await first;
  expect(spawned).toHaveLength(1);
  expect(spawned[0]!.timeout).toBeUndefined();
  const script = spawned[0]!.cmd.at(-1)!;
  expect(script.indexOf("rm -f")).toBeGreaterThan(-1);
  expect(script.indexOf("rm -f")).toBeLessThan(script.indexOf("printf"));
});
