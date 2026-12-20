/**
 * Who counts as the person for the controls over the agents (card 023cba88): the
 * interface mark is a header any process can write, so once the app has
 * registered its key a reserved action needs the app's signature (v2: method,
 * path with query, body digest, time, nonce used once), or a channel an agent
 * does not hold: the server's own calls and a paired device of the owner.
 *
 * @covers PERSON-SIG-01
 * @covers PERSON-SIG-02
 * @covers PERSON-SIG-03
 * @covers PERSON-SIG-04
 * @covers PERSON-SIG-05
 * @covers PERSON-SIG-11
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign, type KeyObject } from "node:crypto";
import { internalRequest } from "../lib/abort-cause";
import { hashToken } from "../lib/device-auth";
import { enrollPersonKey, isVerifiedPerson } from "../lib/person-signature";
import { resetPersonKeyCodeForTests } from "../lib/person-key-code";
import { onPersonKeyChange, setRootInstallerForTests, trustFileOwnerForTests } from "../lib/person-key-store";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, newKey, newSecureEnclaveKey, personRequest, signatureHeader, type SignOptions } from "../lib/person-signature-test-support";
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

describe("PERSON-SIG-03: the channels that count as the person without the app's signature", () => {
  test("the server's own request with the mark (the digest's replies) passes under a key; without the mark it does not", async () => {
    await enrollTestKey();
    const url = new URL("http://localhost/x");
    expect(await verified(internalRequest(url, { method: "POST", headers: INTERFACE_MARK }))).toBe(true);
    expect(await verified(internalRequest(url, { method: "POST" }))).toBe(false);
    expect(await verified(internalRequest(url, { method: "POST", headers: { ...INTERFACE_MARK, ...DAEMON_TOKEN } }))).toBe(false);
  });

  test("a paired device of the owner passes under a key; a guest, a screen, a node, a revoked or an unknown one does not", async () => {
    await enrollTestKey();
    const at = (cookie: string) => personRequest("PUT", "/x", { headers: { ...INTERFACE_MARK, cookie } }).then(verified);
    expect(await at(pair("owner-phone", "owner-person").cookie)).toBe(true);
    expect(await at(pair("guest-phone", "guest-person").cookie)).toBe(false);
    expect(await at(pair("screen", "owner-person", { screen: true }).cookie)).toBe(false);
    expect(await at(pair("node", "owner-person", { node: true }).cookie)).toBe(false);
    expect(await at(pair("revoked", "owner-person", { revoked: true }).cookie)).toBe(false);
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

describe("PERSON-SIG-04: registering the key off macOS (the file store)", () => {
  test("the first key wins; a different one needs the current key's signature; the file is the owner's alone", async () => {
    const first = newKey(), second = newKey();
    expect(await enrollPersonKey(topicsHome(), first.raw, undefined)).toEqual({ ok: true, replaced: false });
    expect(await enrollPersonKey(topicsHome(), second.raw, undefined)).toMatchObject({ ok: false, status: 403 });
    expect(await enrollPersonKey(topicsHome(), second.raw, sign(null, Buffer.from("enroll\nnope"), first.privateKey).toString("base64"))).toMatchObject({ ok: false, status: 403 });
    const proof = sign(null, Buffer.from(`enroll\n${second.raw}`), first.privateKey).toString("base64");
    expect(await enrollPersonKey(topicsHome(), second.raw, proof)).toEqual({ ok: true, replaced: true });
    const path = join(topicsHome(), "person-key.pub");
    expect(readFileSync(path, "utf8").trim()).toBe(second.raw);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await enrollPersonKey(topicsHome(), "AAAA", undefined)).toMatchObject({ ok: false, status: 400 });
  });

  test("the route: GET gives the fingerprint and never the key; an agent cannot register; every change is broadcast", async () => {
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
    expect(await (await call("GET", {})).json()).toEqual({ enrolled: false, fingerprint: null, codeChannel: false });
    expect((await call("POST", DAEMON_TOKEN, { publicKey: k.raw })).status).toBe(403);
    expect((await call("POST", INTERFACE_MARK, { publicKey: k.raw })).status).toBe(200);
    const got = await (await call("GET", {})).json() as { enrolled: boolean; fingerprint: string };
    expect(got.enrolled).toBe(true);
    expect(got.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(got)).not.toContain(k.raw);
    expect(sent).toEqual([{ type: "person-key:changed", from: null, to: got.fingerprint }]);
    // A key that disappears from under the server is seen on the next read.
    clearTestKey();
    expect(await (await call("GET", {})).json()).toEqual({ enrolled: false, fingerprint: null, codeChannel: false });
    expect(sent.at(-1)).toEqual({ type: "person-key:changed", from: got.fingerprint, to: null });
  });
});

describe("PERSON-SIG-05: the Secure Enclave key, and a process of the same user without the gesture", () => {
  const savedCommand = process.env.TOPICS_PERSON_KEY_CODE_COMMAND;
  const savedLegacyEnv = process.env.TOPICS_PERSON_COMPAT;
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
    if (savedLegacyEnv === undefined) delete process.env.TOPICS_PERSON_COMPAT; else process.env.TOPICS_PERSON_COMPAT = savedLegacyEnv;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("a P-256 signature (what the Secure Enclave makes) passes, another key's signature does not", async () => {
    const se = await enrollTestKey(newSecureEnclaveKey());
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: se.privateKey }))).toBe(true);
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key: newSecureEnclaveKey().privateKey }))).toBe(false);
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(false);
  });

  test("without a key, macOS refuses the reserved actions: deleting the key file reopens nothing", async () => {
    delete process.env.TOPICS_PERSON_COMPAT;
    const onMac = process.platform === "darwin";
    await enrollTestKey(newSecureEnclaveKey());
    clearTestKey(); // what an agent of the same user can do to the files
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(!onMac);
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    expect(await verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK }))).toBe(false);
  });

  test("a process of the same user cannot replace the public key: no signature, a wrong signature, a guessed code", async () => {
    const se = await enrollTestKey(newSecureEnclaveKey());
    const read = phone();
    const mine = newSecureEnclaveKey(); // the agent's own software key
    const home = topicsHome();
    expect((await enrollPersonKey(home, mine.raw, undefined)).ok).toBe(false);
    expect((await enrollPersonKey(home, mine.raw, sign("sha256", Buffer.from(`enroll\n${mine.raw}`), mine.privateKey).toString("base64"))).ok).toBe(false);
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
    const proof = sign("sha256", Buffer.from(`enroll\n${next.raw}`), old.privateKey).toString("base64");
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

describe("PERSON-SIG-11: the public key is anchored in a file only root can write", () => {
  let dir = "";
  let anchor = "";
  const savedRoot = process.env.TOPICS_PERSON_KEY_ROOT_FILE;
  const savedOpenDoor = process.env.TOPICS_PERSON_COMPAT;
  const mark = async (key?: KeyObject) => verified(await personRequest("PUT", "/x", { headers: INTERFACE_MARK, key }));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anchor-"));
    anchor = join(dir, "person-key.pub");
    process.env.TOPICS_PERSON_KEY_ROOT_FILE = anchor;
    delete process.env.TOPICS_PERSON_COMPAT;
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    trustFileOwnerForTests(null); // the real rule: the owner must be root, and a test does not run as root
    setRootInstallerForTests(async () => { throw new Error("the person did not confirm"); });
  });
  afterEach(() => {
    if (savedRoot === undefined) delete process.env.TOPICS_PERSON_KEY_ROOT_FILE; else process.env.TOPICS_PERSON_KEY_ROOT_FILE = savedRoot;
    if (savedOpenDoor === undefined) delete process.env.TOPICS_PERSON_COMPAT; else process.env.TOPICS_PERSON_COMPAT = savedOpenDoor;
    delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
    trustFileOwnerForTests(null);
    setRootInstallerForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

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

  test("without the person at the administrator prompt no key is installed, the API cannot do it for the agent", async () => {
    const mine = newSecureEnclaveKey();
    const outcome = await enrollPersonKey(topicsHome(), mine.raw, undefined);
    expect(outcome.ok).toBe(false);
    expect(existsSync(anchor)).toBe(false);
    expect(await mark(mine.privateKey)).toBe(false);
    expect((await enrollPersonKey(topicsHome(), newKey().raw, undefined)).ok).toBe(false); // Ed25519 never accepted here
  });

  test("a file group- or world-writable, or in a folder anyone can write, is not trusted", async () => {
    const key = newSecureEnclaveKey();
    trustFileOwnerForTests(process.getuid?.() ?? 0);
    writeFileSync(anchor, `${key.raw}\n`, { mode: 0o644 });
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    expect(await mark(key.privateKey)).toBe(true);
    chmodSync(anchor, 0o666);
    expect(await mark(key.privateKey)).toBe(false);
    chmodSync(anchor, 0o644);
    chmodSync(dir, 0o777);
    expect(await mark(key.privateKey)).toBe(false);
  });

  test("the person confirms the prompt: the key is installed and its signatures pass", async () => {
    const mine = newSecureEnclaveKey();
    trustFileOwnerForTests(process.getuid?.() ?? 0);
    setRootInstallerForTests(async (path, raw) => { writeFileSync(path, `${raw}\n`, { mode: 0o644 }); });
    chmodSync(dir, 0o755);
    expect(await enrollPersonKey(topicsHome(), mine.raw, undefined)).toEqual({ ok: true, replaced: false });
    expect(await mark(mine.privateKey)).toBe(true);
    expect(await mark(newSecureEnclaveKey().privateKey)).toBe(false);
  });
});
