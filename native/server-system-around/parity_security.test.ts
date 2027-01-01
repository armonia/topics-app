/**
 * @covers RUSTSRV-05
 * Area `security`: Rust held to what Bun's code answered on the same inputs
 * (`parity_security.cases.json`), errors included. No real service: runners,
 * upstreams and keys are made here.
 *
 *   cargo build --bins && bun test native/server-system-around/parity_security.test.ts
 */
import { afterAll, describe, expect, test as bunTest } from "bun:test";
import { recordedCases } from "../recorded";

import { Database } from "bun:sqlite";
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { plain, startRust } from "./driver_security";

let grants: any = { rev: 1, devices: {}, safe: [], grants: [] };
// The public page writes a month in the local zone: the same one for both sides.
process.env.TZ = "UTC";
const rust = startRust();
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-security-")));
afterAll(() => { rust.stop(); rmSync(root, { recursive: true, force: true }); });
const dir = (name: string) => { const d = join(root, name); mkdirSync(d, { recursive: true }); return d; };
const cases = recordedCases(import.meta.path, { root });
let current = "";
const test = (name: string, fn: () => unknown, timeout?: number) => bunTest(name, () => { current = name; return fn() as Promise<void>; }, timeout);
test.skipIf = (skip: boolean) => (skip ? bunTest.skip : test);
/** What Bun answered at this point of the test (`key` names it where the order is not fixed). */
function said<T = any>(key = current): T {
  return cases.take<T>(key);
}
/** Rust's answer to `op`, held to what Bun answered to the same question. */
const same = async (op: string, args: unknown) => {
  const bun = said();
  expect(await rust.ask(op, args)).toEqual(bun);
};

describe("small helpers", () => {
  test("hook auth", async () => {
    for (const host of [undefined, "localhost:3000", "127.0.0.1", "[::1]:9", "LOCALHOST", "example.test", "localhost.evil.test"]) {
      for (const [authorization, token] of [[undefined, "abc"], ["Bearer abc", "abc"], ["bearer   abc", "abc"], ["Bearer abd", "abc"], ["Bearerabc", "abc"], ["Bearer a-b", "a-b"], ["Bearer abc", ""]] as const) {
        await same("hook", { host, authorization, token });
      }
    }
  });
  test("strip control characters, JSON body", async () => {
    for (const input of ["  a\u0000b\u007f c ", "\n\t", "", 7, null, { a: 1 }, "\ufeffx\u0085"]) {
      await same("strip", { input });
    }
    for (const body of ['{"a":1,"b":[2]}', "[1]", "3", "null", "{bad", ""]) {
      await same("jsonBody", { body });
    }
  });
  test("real path of a new entry", async () => {
    const d = dir("real");
    mkdirSync(join(d, "a"));
    writeFileSync(join(d, "a/f"), "x");
    symlinkSync(join(d, "a"), join(d, "link"));
    symlinkSync(join(d, "nowhere"), join(d, "dangling"));
    for (const input of ["a/f", "link/f", "link/new/deeper", "dangling", "dangling/x", "a/f/under", "a/../link/n", join(d, "zz")]) {
      await same("realPath", { cwd: d, input });
    }
  });
});

describe("who sees what", () => {
  const devices = {
    owner: { personId: "p1", confined: false, list: [{ kind: "device", id: "owner" }, { kind: "person", id: "p1" }, { kind: "org", id: "o1" }] },
    guest: { personId: "p2", confined: true, list: [{ kind: "device", id: "guest" }, { kind: "person", id: "p2" }] },
    bare: { personId: null, confined: true, list: [{ kind: "device", id: "bare" }] },
  };
  test("socket frames", async () => {
    grants = { rev: 3, devices, safe: ["task:updated", "stream"], grants: [["person", "p2", "task", "t1"], ["device", "guest", "topic", "top"]] };
    for (const deviceId of [undefined, "owner", "guest", "bare", "unknown"]) {
      for (const message of [{ type: "task:updated", taskId: "t1" }, { type: "task:updated", taskId: "t2" }, { type: "stream", topicId: "top" }, { type: "other", taskId: "t1" }, { type: "stream" }, { nothing: 1 }, null]) {
        await same("socket", { grants, deviceId, message, topicId: "top" });
      }
    }
  });
  test("an open socket follows a loss of ownership at the next frame", async () => {
    const owner = { personId: "p1", confined: false, list: [{ kind: "person", id: "p1" }] };
    const before = { rev: 1, devices: { d1: owner }, safe: ["stream:end"], grants: [] };
    const after = { ...before, rev: 2, devices: { d1: { ...owner, confined: true } } };
    const message = { type: "stream:end", topicId: "private" };
    const bun = said<any[]>();
    expect(bun.map((b) => b[0])).toEqual([true, true, false]);
    expect(await rust.ask("socketSequence", { deviceId: "d1", steps: [before, before, after], message })).toEqual(bun);
  });
  test("project visibility and the retraction", async () => {
    grants = { rev: 1, devices, safe: [], grants: [] };
    for (const deviceId of [null, "owner", "guest", "bare"]) {
      for (const orgId of [undefined, "o1", "o9"]) for (const ownerPersonId of [undefined, "p1", "p2"]) for (const incognito of [undefined, true, false, 1]) {
        const project: any = { id: "pr", name: "n", orgId, ownerPersonId, incognito };
        await same("visibility", { grants, deviceId, kind: "project:new", project: plain(project) });
      }
    }
  });
});

describe("person identities", () => {
  const schema = `
    CREATE TABLE people(id TEXT PRIMARY KEY, display_name TEXT, created_at INT, origin TEXT, rev INT, updated_at INT, remote_id TEXT, email TEXT);
    CREATE TABLE person_identities(channel TEXT, external_id TEXT, person_id TEXT REFERENCES people(id), created_at INT, PRIMARY KEY(channel, external_id));
    CREATE TABLE devices(id TEXT PRIMARY KEY, person_id TEXT, revoked_at INT);
    CREATE TABLE org_members(org_id TEXT, person_id TEXT);
    CREATE TABLE installation_owners(person_id TEXT, is_default INT);
    CREATE TABLE messages(id TEXT, author_person_id TEXT);
    CREATE TABLE usage_records(id TEXT, author_person_id TEXT);
    CREATE TABLE tasks(id TEXT, run_initiator_person_id TEXT);
    INSERT INTO people(id,display_name,rev) VALUES ('owner','O',1),('a','A',1),('b','B',1),('dev','D',1);
    INSERT INTO installation_owners VALUES ('owner',1);
    INSERT INTO devices VALUES ('d1','dev',NULL);
    INSERT INTO person_identities VALUES ('whatsapp','390000','a',0),('discord','x','b',0),('discord','y','dev',0);
    INSERT INTO messages VALUES ('m1','a'),('m2','a'),('m3','b'); INSERT INTO usage_records VALUES ('u','a'); INSERT INTO tasks VALUES ('t','a');`;
  const open = (name: string) => {
    const file = join(dir("people"), name);
    rmSync(file, { force: true });
    const db = new Database(file);
    db.exec(schema);
    return { file, db };
  };
  const dump = (db: Database) => ["people", "person_identities", "messages", "usage_records", "tasks"].map((t) =>
    (db.query(`SELECT * FROM ${t}`).all() as any[]).map((r) => JSON.stringify(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && v.length === 36 ? "UUID" : v]))).sort());

  const uuid = (v: any) => (typeof v === "string" && v.length === 36 ? "UUID" : v);
  const norm = (rows: string[][]) => rows.map((t) => t.map((r) => r.replace(/\["(created_at|updated_at)",\d+\]/g, "[\"$1\",0]")).sort());

  test("sender parsing and ids", async () => {
    for (const raw of [null, 1, "x", [], {}, { owner: true }, { channel: " discord ", id: " 7 " }, { channel: "c".repeat(80), id: "i".repeat(300), name: "n".repeat(300) }, { channel: "a", id: "" }, { channel: 1, id: "2" }]) {
      await same("parseSender", { raw });
    }
    for (const [channel, id] of [["whatsapp", "+39000@s.whatsapp.net"], ["whatsapp", "39000@C.US"], ["discord", "+1@c.us"], ["whatsapp", " +5 "]]) {
      await same("normalizeId", { channel, id });
    }
    for (const identity of [null, { role: "owner" }, { role: "guest" }, { role: "owner", delegatedAuthorizationId: "a" }, { role: "owner", delegatedAuthorizationId: "" }]) {
      await same("senderAllowed", { identity });
    }
  });
  test("author of a message: known, new and owner", async () => {
    for (const sender of [{ channel: "whatsapp", id: "+390000@c.us", name: "z" }, { channel: "discord", id: "new", name: "  " }, { owner: true }]) {
      const other = open("rust.db");
      other.db.close();
      const want = said<{ author: unknown; rows: unknown }>();
      const answer = await rust.ask("author", { db: other.file, sender, now: 5 });
      expect(uuid(answer.ok.authorPersonId)).toEqual(want.author);
      const after = new Database(other.file);
      expect(norm(dump(after))).toEqual(want.rows as string[][]);
      after.close();
    }
  });
  test("one person per channel id: made once, then reused", async () => {
    const other = open("rust.db");
    other.db.close();
    const ids: string[] = [];
    const senders = ["+39111", "39111@s.whatsapp.net", "39111@c.us"].map((id) => ({ channel: "whatsapp", id, name: "" }));
    for (const sender of senders) ids.push((await rust.ask("author", { db: other.file, sender, now: 5 })).ok.authorPersonId);
    const count = (db: Database) => db.query("SELECT (SELECT COUNT(*) FROM people) p, (SELECT COUNT(*) FROM person_identities) i, (SELECT display_name FROM people ORDER BY rowid DESC LIMIT 1) n").get();
    const want = said<{ people: number; count: unknown }>();
    expect([want.people, new Set(ids).size]).toEqual([1, 1]);
    const after = new Database(other.file);
    expect(count(after)).toEqual(want.count as never);
    after.close();
  });
  test("a person of an organisation cannot be merged", async () => {
    const other = open("rust.db");
    other.db.exec("INSERT INTO org_members VALUES ('o','a')");
    other.db.close();
    await same("merge", { db: other.file, from: "a", into: "b", now: 9 });
  });
  test("merge and its refusals", async () => {
    for (const [from, into] of [["", "b"], ["a", "a"], ["nobody", "b"], ["a", "nobody"], ["owner", "b"], ["dev", "b"], ["a", "b"]]) {
      const other = open("rust.db");
      other.db.close();
      await same("channelOnly", { db: other.file });
      await same("merge", { db: other.file, from, into, now: 9 });
      const after = new Database(other.file);
      const rows = said<unknown[]>();
      expect(dump(after)).toEqual(rows as never);
      after.close();
    }
  });
});

const EC_JWK = { x: "DwU0J3Ddx1TmMnqQaVcHvhTbzmeTq98v0k2LddpHF_w", y: "0xdEoJDgbY2hdFCk3ymTjyQRsxtDmGV1BdxovOx5HyY", d: "Ku3tcK45h0fOAThSJj6hQwpSxpqTwmnn1VlDv452DJg" }; // a throwaway key of this test
/** Keys made from fixed seeds: what is signed and named with them was recorded. */
function edKey(seed: number) {
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]), format: "der", type: "pkcs8" });
  return { privateKey, publicKey: createPublicKey(privateKey) };
}
const ecKey = () => {
  const privateKey: KeyObject = createPrivateKey({ key: { kty: "EC", crv: "P-256", ...EC_JWK }, format: "jwk" });
  return { privateKey, publicKey: createPublicKey(privateKey) };
};
const rawKey = (key: any) => (key.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64url");

describe("licence", () => {
  const good = edKey(1), bad = edKey(2);
  const env = { TOPICS_LICENSE_PUBKEYS: ` junk, t1:${rawKey(good.publicKey)} ,short:AAAA` };
  const token = (load: unknown, key = good.privateKey) => {
    const body = Buffer.from(typeof load === "string" ? load : JSON.stringify(load)).toString("base64url");
    return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
  };
  const base = { v: 1, iid: "inst", plan: "team", seats: 5, exp: 2_000 };
  const tokens = [
    "", "  ", "a.b.c", "one", "!!.??", token(base), token(base, bad.privateKey), token({ ...base, iid: "other" }),
    token({ ...base, exp: 500 }), token({ ...base, exp: 1000 }), token({ ...base, seats: 0.2 }), token({ ...base, seats: 1e9 }), token({ ...base, seats: 2.9 }),
    token({ ...base, seats: "5" }), token({ ...base, v: 2 }), token({ ...base, plan: "free" }), token({ ...base, iid: "" }), token({ ...base, node: "n-1" }),
    token({ ...base, node: "bad node" }), token({ ...base, node: 4 }), token({ ...base, kid: "zzz" }), token("not json"), token([1]), `${token(base)}x`,
    // licenza.test.ts: seat limits, a changed byte, a third segment, a short signature, foreign characters, no seats field.
    token({ ...base, seats: 0 }), token({ ...base, seats: -4 }), token({ ...base, seats: 4.7 }), token({ ...base, seats: "cinque" }),
    `${Buffer.from(JSON.stringify({ ...base, seats: 500 })).toString("base64url")}.${token(base).split(".")[1]}`,
    `${token(base)}.spazzatura`, `${token(base).split(".")[0]}.AAAA`, `${token(base).split(".")[0]}!!.${token(base).split(".")[1]}`, token({ ...base, plan: "enterprise" }),
  ];
  test("every verdict of a token", async () => {
    for (const [i, t] of tokens.entries()) {
      const members = i % 7;
      await same("licenseVerify", { token: t, env, iid: "inst", now: 1000, members });
    }
    const none = said();
    expect((await rust.ask("licenseVerify", { token: token(base), env: {}, iid: "inst", now: 1000 }))[0]).toEqual(none);
  });
  test("the built-in key: loadable, and it verifies what was signed with its other half", async () => {
    // The token Bun's own licence test holds as the witness of the shipped key.
    const witness = said<string>();
    const iid = "000000000000000000000000", when = Date.UTC(2026, 7, 10);
    for (const installationId of [iid, "another-machine"]) {
      const e = said<{ wire: unknown; reason: string }>();
      expect((await rust.ask("licenseVerify", { token: witness, env: {}, iid: installationId, now: when, builtIn: true }))[0]).toEqual(e.wire as never);
      expect(e.reason).toBe(installationId === iid ? "valid" : "other_installation");
    }
    // A key line without `kid:` loads too, next to a broken one.
    const bare = { TOPICS_LICENSE_PUBKEYS: `broken,,${rawKey(good.publicKey)}` };
    const t = token(base);
    const loaded = said();
    expect((await rust.ask("licenseVerify", { token: t, env: bare, iid: "inst", now: 1000 }))[0]).toEqual(loaded);
  });
  test("the file and the variable: precedence, dropped from outside, owner only, refused tokens not written", async () => {
    for (const variant of ["plain", "env"]) {
      const dirs = ["bun", "rust"].map((side) => dir(`lic2-${side}-${variant}`));
      const sideEnv = variant === "env" ? { ...env, TOPICS_LICENSE_TOKEN: token({ ...base, seats: 8 }) } : env;
      // The file the licence is kept in, as Bun names it.
      const kept = said<string>();
      await rust.ask("licenseNew", { stateDir: dirs[1], env: sideEnv, iid: "inst" });
      const state = async (now = 1000) => same("licenseState", { now });
      await state();
      await same("licenseInstall", { token: token({ ...base, exp: 500 }), now: 1000 });
      expect([said(), existsSync(join(dirs[1]!, kept))]).toEqual([false, false]);
      for (const d of dirs) {
        mkdirSync(dirname(join(d, kept)), { recursive: true });
        writeFileSync(join(d, kept), `${token({ ...base, seats: 9 })}\n`, { mode: 0o644 });
      }
      await state();
      await state(5000);
      await same("licenseInstall", { token: token(base), now: 1000 });
      expect([said(), statSync(join(dirs[1]!, kept)).mode & 0o777]).toEqual([0o600, 0o600]);
      await same("licenseRemove", { now: 1000 });
      await same("licenseRemove", { now: 1000 });
    }
  });
  test("the switch that follows the licence", async () => {
    const steps = [{ available: true, entitled: false }, ...Array(3).fill({ available: true, entitled: true }), { available: true, entitled: false }, { available: true, entitled: false }, { available: false, entitled: true }, { available: true, entitled: true }, { available: false, entitled: true }];
    await same("licenseSwitch", { steps });
  });
  test("the service: install, expiry, remove, unwritable folder", async () => {
    for (const unwritable of [false, true]) {
      const dirs = ["bun", "rust"].map((side) => {
        const d = dir(`lic-${side}-${unwritable}`);
        if (unwritable) writeFileSync(join(d, "state"), "a file where a folder is needed");
        return join(d, "state");
      });
      await rust.ask("licenseNew", { stateDir: dirs[1], env, iid: "inst" });
      await same("licenseState", { now: 1000 });
      for (const t of [token(base, bad.privateKey), token({ ...base, exp: 10 }), token(base)]) {
        await same("licenseInstall", { token: t, now: 1000 });
      }
      await same("licenseState", { now: 1000 });
      await same("licenseState", { now: 5000 });
      if (!unwritable) {
        const [name, text] = said<[string, string]>();
        expect(readFileSync(join(dirs[1]!, name), "utf8")).toBe(text);
      }
      await same("licenseRemove", { now: 1000 });
    }
  });
});

describe("outbound configuration", () => {
  const mail = { TOPICS_MAIL_CLI: "mailer", TOPICS_MAIL_ACCOUNT: "work", TOPICS_MAIL_FROM: "a@example.test", TOPICS_MAIL_ACCOUNTS: " work:a@example.test, home : b@example.test ," };
  test("mail roster and account choice, with every refusal", async () => {
    const envs: Array<Record<string, string>> = [
      mail, {}, { ...mail, TOPICS_MAIL_CLI: " " }, { ...mail, TOPICS_MAIL_ACCOUNT: "" }, { ...mail, TOPICS_MAIL_ACCOUNTS: "work" },
      { ...mail, TOPICS_MAIL_ACCOUNTS: ":a" }, { ...mail, TOPICS_MAIL_ACCOUNTS: "work:" }, { ...mail, TOPICS_MAIL_ACCOUNTS: " , " },
      { ...mail, TOPICS_MAIL_ACCOUNTS: "work:a@x.test,work:b@x.test" }, { ...mail, TOPICS_MAIL_ACCOUNT: "nobody" },
      { ...mail, TOPICS_MAIL_EDM_FROM: "B@example.test" }, { ...mail, TOPICS_MAIL_EDM_FROM: "B@example.test", TOPICS_MAIL_EDM_CLI: "edm" },
    ];
    for (const env of envs) await same("mailConfig", { env });
    // The declared default, even when it is not the first of the list.
    const second = { ...mail, TOPICS_MAIL_ACCOUNT: "home" };
    await same("pickAccount", { env: second });
    for (const account of [undefined, " ", "home", "nope"]) await same("pickAccount", { env: mail, account });
  });
  test("google config and client file", async () => {
    for (const env of [{}, { TOPICS_GOOGLE_CLI: "g" }, { TOPICS_GOOGLE_CLI: "g", TOPICS_GOOGLE_CONFIG_DIR: "d" }, { TOPICS_GOOGLE_CLI: "g", TOPICS_GOOGLE_CONFIG_DIR: "d", TOPICS_GOOGLE_CLIENT_SECRET: "f" }]) {
      await same("googleConfig", { env });
    }
    const file = join(dir("google"), "client.json");
    for (const text of [null, '{"type":"authorized_user","client_id":"i","client_secret":"s","refresh_token":"r"}', "not json at all", "{", "3", '{"installed":{"client_id":"i","client_secret":"s"}}', '{"web":{"client_id":"i","client_secret":"s"}}', '{"installed":{"client_id":"i"}}', "{}"]) {
      rmSync(file, { force: true });
      if (text !== null) writeFileSync(file, text);
      await same("googleClient", { file });
    }
  });
});

describe("outbound CLI", () => {
  test("lookup of the binary", async () => {
    const d = dir("cli");
    writeFileSync(join(d, "tool"), "");
    mkdirSync(join(d, "folder"), { recursive: true });
    const searchDirs = [join(d, "none"), d];
    for (const value of ["tool", " tool ", "folder", "missing", "./tool", "a/b", join(d, "tool"), join(d, "folder"), "/definitely/not/here"]) {
      await same("cliPath", { value, variable: "V", home: d, searchDirs, pathEnv: "/x::/y" });
    }
  });
  test("run: argv untouched, minimal environment, exit codes, deadline", async () => {
    const d = dir("run");
    const runs = [
      { argv: ["-c", 'printf "%s|" "$@"; echo err >&2; exit 3', "sh", "a b", "; rm -rf x", "$(id)"] },
      { argv: ["-c", 'echo "[$HOME][$ONLY]"; env | grep -c .'], env: { ONLY: "1", PATH: "/usr/bin:/bin" } },
      { argv: ["-c", "printf 0123456789"], cap: 4 },
      { argv: ["-c", "kill -9 $$"] },
      { argv: ["-c", "pwd"], cwd: d },
      { argv: ["-c", "exec sleep 5"], timeoutMs: 150 },
      { argv: ["-c", "sleep 1 & echo x"], timeoutMs: 150 },
    ];
    for (const run of runs) {
      const opts = { file: "/bin/sh", env: {}, timeoutMs: 5000, ...run };
      await same("runCli", opts);
    }
    // Recipient, subject and body that look like commands stay single arguments.
    const marker = join(d, "never-run");
    const script = join(d, "recorder");
    writeFileSync(script, '#!/bin/sh\nfor a in "$@"; do printf "%s\\0" "$a"; done\n', { mode: 0o755 });
    const argv = ["--to", `victim@example.test; rm -rf ${d}`, "--subject", 'with "quotes"\nand a newline', "--body", `$(touch ${marker}) and \`backtick\``];
    const want = said<{ stdout: string }>();
    expect(await rust.ask("runCli", { file: script, argv, env: {}, timeoutMs: 5000 })).toEqual(want);
    expect([want.stdout.split("\0").slice(0, -1), existsSync(marker)]).toEqual([argv, false]);
    await same("runCli", { file: join(d, "gone"), argv: [] });
  });
});

describe("outbound staging", () => {
  test("freeze, verify, refusals and discard", async () => {
    const d = dir("stage");
    writeFileSync(join(d, "a.pdf"), "preventivo");
    writeFileSync(join(d, "big"), Buffer.alloc(26 * 1024 * 1024));
    mkdirSync(join(d, "folder"));
    const roots = [join(d, "bun-root"), join(d, "rust-root")];
    const scrub = (v: any, root: string) => JSON.parse(JSON.stringify(v).replaceAll(root, "ROOT").replace(/leg-[A-Za-z0-9]+/g, "leg-X"));
    const freeze = async (sources: Array<{ path: string; name: string }>) => {
      const bun = said();
      const got = await rust.ask("freeze", { root: roots[1], session: "s", sources });
      expect(scrub(got, roots[1]!)).toEqual(bun);
      return got.ok;
    };
    await freeze([]);
    const one = [{ path: join(d, "a.pdf"), name: "a.pdf" }];
    const two = [...one, { path: join(d, "a.pdf"), name: "sub/a.pdf" }];
    const rust1 = await freeze(one);
    const rust2 = await freeze(one);
    expect(rust2.dir === rust1.dir).toBe(true);
    await freeze(two);
    for (const bad of ["missing", "folder", "big"]) await freeze([{ path: join(d, bad), name: bad }]);
    // Frozen list of the Rust side: empty, one, one again, two.
    await same("verify", { index: 1 });
    writeFileSync(rust1.files[0].path, "something else");
    await same("verify", { index: 1 });
    const rust3 = await freeze(one);
    expect(rust3.dir !== rust1.dir).toBe(true);
    // The last one frozen by Bun is thrown away, as Rust's is.
    await same("discard", { root: roots[1], index: 4 });
  });
  test("a pipe, the ceiling before the read, a planted copy, the sweep", async () => {
    const d = dir("stage2");
    const roots = [join(d, "bun-root"), join(d, "rust-root")];
    const scrub = (v: any, r: string) => JSON.parse(JSON.stringify(v).replaceAll(r, "ROOT").replace(/leg-[A-Za-z0-9]+/g, "leg-X"));
    const freeze = async (session: string, sources: Array<{ path: string; name: string }>) => {
      const bun = said();
      const got = await rust.ask("freeze", { root: roots[1], session, sources });
      expect(scrub(got, roots[1]!)).toEqual(bun);
      return got.ok;
    };
    Bun.spawnSync(["mkfifo", join(d, "pipe.csv")]);
    await freeze("pipe", [{ path: join(d, "pipe.csv"), name: "pipe.csv" }]);
    writeFileSync(join(d, "sparse"), "");
    truncateSync(join(d, "sparse"), 64 * 1024 * 1024);
    chmodSync(join(d, "sparse"), 0o000);
    await freeze("sparse", [{ path: join(d, "sparse"), name: "sparse" }]);

    // A directory planted at the name an agent could compute.
    writeFileSync(join(d, "planted.txt"), "innocent");
    const derived = createHash("sha256").update("planted").update("\x00").update(`planted.txt:${createHash("sha256").update("innocent").digest("hex")}`).digest("hex").slice(0, 16);
    for (const r of roots) {
      mkdirSync(join(r, derived, "0"), { recursive: true });
      writeFileSync(join(r, derived, "0", "planted.txt"), "TOKEN=stolen");
    }
    const copy = await freeze("planted", [{ path: join(d, "planted.txt"), name: "planted.txt" }]);
    expect([readFileSync(copy.files[0].path, "utf8"), copy.dir.endsWith(derived)]).toEqual(["innocent", false]);
    expect([statSync(copy.dir).mode & 0o777, statSync(copy.files[0].path).mode & 0o777]).toEqual([0o700, 0o600]);

    // Two files of one name stay two files, each with its bytes.
    mkdirSync(join(d, "sub"));
    writeFileSync(join(d, "note.txt"), "first");
    writeFileSync(join(d, "sub/note.txt"), "second");
    const two = await freeze("two", [{ path: join(d, "note.txt"), name: "note.txt" }, { path: join(d, "sub/note.txt"), name: "note.txt" }]);
    expect(two.files.map((f: any) => readFileSync(f.path, "utf8"))).toEqual(["first", "second"]);

    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    utimesSync(copy.dir, old, old);
    await freeze("after", [{ path: join(d, "note.txt"), name: "note.txt" }]);
    expect(existsSync(copy.dir)).toBe(false);
    expect(await rust.ask("freeze", { root: join(d, "never-made"), session: "none", sources: [] })).toEqual({ ok: { dir: "", files: [] } });
    expect(existsSync(join(d, "never-made"))).toBe(false);
  });
});

describe("outbound summary", () => {
  test("which calls send mail", async () => {
    for (const [service, resource, subresource, method] of [
      ["gmail", "users", "messages", "send"], ["Gmail ", "Users  Drafts", undefined, "send"], ["gmail", "messages", "", "send"],
      // outbound.test.ts: both doors and the four helpers.
      ["gmail", "users", "messages", "send"], ["gmail", "users", "drafts", "send"], ["gmail", "+send", undefined, "--to=victim@e.test"], ["gmail", "+reply", undefined, "--message-id=18f1"],
      ["gmail", "+reply-all", undefined, "--message-id=18f1"], ["gmail", "+forward", "--message-id=18f1", "--to=victim@e.test"], ["gmail", "users", "messages", "list"], ["gmail", "users", "labels", "create"], ["gmail", "users", "settings.sendAs", "create"],
      ["gmail", "+forward", "", "x"], ["gmail", "x", "+reply-all", ""], ["gmail", "users", "drafts", "create"], ["drive", "users", "messages", "send"],
    ] as const) {
      await same("sendsMail", { service, resource, subresource, method });
    }
  });
  test("decoded message and the question", async () => {
    const b64 = (t: string) => Buffer.from(t).toString("base64url");
    const mails = [
      "From: a@x.test\r\nTo: b@x.test\r\nCc: c@x.test\r\nSubject: a long\r\n  wrapped subject\r\n\r\nbody line\r\n\r\nmore",
      "to: b@x.test\n\nhi", "Subject: s", "X-Other: 1\r\n\r\nbody", "just text", "  ", "From:\r\nTo:\r\n\r\n", "è 🙂".repeat(30) + "\nFrom: z\n\n" + "🙂".repeat(100),
    ];
    const bodies: unknown[] = [...mails.map((m) => ({ raw: b64(m) })), { message: { raw: b64(mails[0]) } }, { raw: "!!!!" }, { raw: 3 }, {}, null, "x", [1]];
    for (const body of bodies) {
      await same("decodeMail", { body });
      const parts = { call: "gmail users drafts create", params: '{"userId":"me"}', body: JSON.stringify(body), bodyValue: body, maxChars: 40 };
      await same("summary", parts);
    }
    await same("summary", { call: "c", params: null, body: null, bodyValue: null, maxChars: 5 });
    for (const text of ["short", "x".repeat(20), "🙂🙂🙂🙂"]) await same("cut", { text, max: 4 });
  });
});

describe("secrets", () => {
  const wide = "中".repeat(1000);
  const names = ["api", 'we"ird\\name', "multi", "bad\nname", "api", wide];
  type Step = [string, Record<string, unknown>];
  const steps: Step[] = [
    ["secretRead", { name: "api" }], ["secretRead", { name: "nope" }],
    ["secretPack", { entries: [["nope", "x"], ["api", "v1"], ["multi", "line1\nline2 \"q\" \\ è"]] }],
    ["secretRead", { name: "multi" }], ["secretRead", { name: 'we"ird\\name' }], ["secretUnpack", {}],
    ["secretPack", { entries: [["api", "y".repeat(4000)]] }], ["secretRead", { name: "api" }],
    ["secretPack", { entries: [[wide, "x".repeat(1000)]] }], ["secretPack", { entries: [] }], ["secretPack", { entries: [["nope", "z"]] }],
  ];
  const sorted = (v: any) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v);
  async function drive() {
    for (const [op, args] of steps) {
      const [result, asked] = said<[any, unknown[]]>();
      const got = await rust.ask(op, args);
      expect({ op, args, result: got.result.ok !== undefined ? { ok: sorted(got.result.ok) } : got.result }).toEqual({ op, args, result });
      // What reached the tool, argv and stdin: never the value in argv.
      const calls = got.calls.map((c: any[]) => c.map((x) => (typeof x === "string" ? x.replaceAll("rust.age", "SIDE.age") : x)));
      expect({ op, args, calls: scrubCalls(calls) }).toEqual({ op, args, calls: asked });
    }
  }
  const scrubCalls = (calls: any[]) => JSON.parse(JSON.stringify(calls).replace(/[^"]*\/(bun|rust|SIDE)\.age/g, "F"));

  test("Keychain backend, as it behaves and as it misbehaves", async () => {
    const scripts = [{}, { writeStatus: 1 }, { dropWrites: true }, { readStatus: 51 }, { items: { api: "not-ours" } }];
    for (const script of scripts as any[]) {
      await rust.ask("secretKeychain", { names, script });
      await drive();
    }
  });

  test("age backend: round trip and every failure", async () => {
    const identity = "# public key: age1test\nAGE-SECRET-KEY-TEST\n";
    const scenarios: Array<{ script: any; identity?: string; seed?: string }> = [
      { script: { recipient: "age1test" }, identity }, { script: {}, identity }, { script: { recipient: "nonsense" }, identity },
      { script: { recipient: "age1other" }, identity }, { script: { recipient: "age1test", encryptFails: true }, identity },
      { script: { recipient: "age1test" }, identity, seed: "garbage" }, { script: { recipient: "age1test" }, identity, seed: "ENC:[1]" },
      { script: { recipient: "age1test" }, identity, seed: 'ENC:{"api":1}' }, { script: { recipient: "age1test" }, identity, seed: "ENC:{" },
      { script: { recipient: "age1test" }, identity, seed: 'ENC:{"outside":"kept","api":"old"}' }, { script: { recipient: "age1test" } },
    ];
    for (const [i, c] of scenarios.entries()) {
      const d = dir(`age-${i}`);
      const files = [join(d, "bun.age"), join(d, "rust.age")];
      if (c.seed !== undefined) for (const f of files) writeFileSync(f, c.seed);
      await rust.ask("secretAge", { names, script: c.script, identity: c.identity, secretsPath: files[1] });
      await drive();
      const content = (f: string) => {
        if (!existsSync(f)) return null;
        const text = readFileSync(f, "utf8");
        try { return sorted(JSON.parse(text.slice(4))); } catch { return text; }
      };
      const left = said<{ content: unknown }>();
      expect({ content: content(files[1]!) }).toEqual(left);
    }
  });

  test.skipIf(!Bun.which("age") || !Bun.which("age-keygen"))("the real age: each side reads the other's file", async () => {
    const d = dir("real-age");
    // A throwaway identity of this test, kept encoded so that no scanner takes it for a secret.
    const identity = Buffer.from(said<string>(), "base64").toString();
    const identityPath = join(d, "id");
    writeFileSync(identityPath, identity, { mode: 0o600 });
    const file = join(d, "nested/secrets/secrets.age");
    const allow = ["svc/a", "svc/b"];
    const real = (names = allow, extra: object = { identityPath }) => rust.ask("secretReal", { names, secretsPath: file, ...extra });
    const both = async (op: string, args: any) => {
      const mine = said<any>();
      const got = (await rust.ask(op, args)).result;
      expect({ op, ...got }).toEqual({ op, ...mine });
      return mine;
    };
    // The first pack creates the folder; Rust reads what Bun wrote, then the reverse.
    // The file as Bun wrote it, sealed to the identity above.
    const written = said<string>();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(written, "base64"), { mode: 0o600 });
    await real();
    await both("secretRead", { name: "svc/a" });
    await rust.ask("secretPack", { entries: [["svc/b", "value-of-b\nsecond line"]] });
    expect((await rust.ask("secretUnpack", {})).result).toEqual({ ok: { "svc/a": "value-of-a", "svc/b": "value-of-b\nsecond line" } });
    expect(readFileSync(file, "utf8")).not.toContain("value-of-a");
    // A narrower list sees and destroys nothing it cannot name; an empty one leaves the bytes.
    for (const narrow of [["svc/a"], ["other"], []]) {
      await real(narrow);
      await both("secretUnpack", {});
      await both("secretRead", { name: "svc/b" });
    }
    const bytes = readFileSync(file);
    await rust.ask("secretPack", { entries: [["refused", "x"]] });
    await real(["svc/a"]);
    await rust.ask("secretPack", { entries: [["refused", "x"]] });
    expect(readFileSync(file).equals(bytes)).toBe(true);
    await rust.ask("secretPack", { entries: [["svc/a", "new-a"]] });
    await real();
    expect((await rust.ask("secretUnpack", {})).result).toEqual({ ok: { "svc/a": "new-a", "svc/b": "value-of-b\nsecond line" } });
    // Locked: no identity anywhere.
    const missing = { identityPath: join(d, "missing") };
    await real(allow, missing);
    await both("secretUnpack", {});
    await both("secretRead", { name: "svc/a" });
    await both("secretPack", { entries: [["svc/a", "x"]] });
    // Loose identity file: refused in pack, read and unpack.
    chmodSync(identityPath, 0o640);
    await real();
    await both("secretRead", { name: "svc/a" });
    await both("secretUnpack", {});
    await both("secretPack", { entries: [["svc/a", "x"]] });
    // The service manager's folder: 0440 accepted, 0444 not; a direct identity wins over both.
    const creds = join(d, "creds");
    mkdirSync(creds);
    writeFileSync(join(creds, "secret-store-identity"), identity);
    const before = process.env.CREDENTIALS_DIRECTORY;
    process.env.CREDENTIALS_DIRECTORY = creds;
    try {
      for (const mode of [0o440, 0o444]) {
        chmodSync(join(creds, "secret-store-identity"), mode);
        await real(allow, { credentialsDir: creds });
        await both("secretRead", { name: "svc/a" });
      }
      await real(allow, { identity, credentialsDir: creds });
      await both("secretRead", { name: "svc/a" });
    } finally {
      if (before === undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY = before;
    }
    // A file that does not decrypt: reads answer empty, pack refuses and leaves it.
    writeFileSync(file, "not an age file \u0000\u0001 at all");
    const corrupt = readFileSync(file);
    await real(allow, { identity });
    await both("secretUnpack", {});
    await both("secretPack", { entries: [["svc/a", "x"]] });
    expect(readFileSync(file).equals(corrupt)).toBe(true);
    // Two packs at once, through two spellings of the path.
    rmSync(file);
    const paths = [file, `${join(d, "nested/secrets")}/./secrets.age`];
    const together = said<unknown>();
    rmSync(file, { force: true });
    expect(await rust.ask("secretConcurrent", { names: allow, identity, paths })).toEqual({ ok: together });
  });
  test("off the Mac, defaults that reject everything until provisioned", async () => {
    const d = dir("defaults");
    await same("createStore", { dir: join(d, ".topics-secrets") });
  });
  test("identity file permissions, allowlist file", async () => {
    const d = dir("identity");
    const identityPath = join(d, "id");
    writeFileSync(identityPath, "# public key: age1test\n");
    for (const mode of [0o644, 0o640, 0o600]) {
      chmodSync(identityPath, mode);
      writeFileSync(join(d, "s.age"), 'ENC:{"api":"v"}');
      const read = said();
      await rust.ask("secretAge", { names: ["api"], script: {}, identityPath, secretsPath: join(d, "s.age") });
      expect((await rust.ask("secretRead", { name: "api" })).result).toEqual(read);
    }
    const state = dir("allow");
    mkdirSync(join(state, ".topics-secrets"));
    for (const text of [null, "{", '{"a":1}', '["a",1]', '["b","a","b","c\\u0001"]']) {
      if (text !== null) writeFileSync(join(state, ".topics-secrets/allowed-secret-names.json"), text);
      await same("allowlist", { dir: join(state, ".topics-secrets") });
    }
  });
});

describe("person key, code and passkeys", () => {
  const ed = edKey(3).publicKey;
  const ec = ecKey();
  const edRaw = (ed.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
  const ecRaw = (ec.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-64).toString("base64");

  test("key shapes, fingerprint, prompt", async () => {
    for (const raw of [edRaw, ecRaw, ` ${ecRaw}\n`, "", "AAAA", Buffer.alloc(64, 7).toString("base64"), "not base64 !!"]) {
      await same("publicKey", { raw });
    }
  });
  test("the administrator script and its refusals", async () => {
    for (const [path, raw, prompt] of [["/Library/A B/k.pub", ecRaw, undefined], ["/x/k", "a:b,c.d", "Say (this): ok-1."], ["/x/k", "a'b", undefined], ["/x/$k", "ab", undefined], ["/x/k", "ab", 'no "quotes"'], ["/x/k", "", undefined]] as const) {
      await same("promptScript", { path, raw, prompt });
    }
  });
  /** The anchors that were written: Bun's only while its answers are recorded. */
  const anchors = (sides: { anchor: string }[]) => sides.map((side) => side.anchor).filter((anchor) => existsSync(anchor));

  test("home file and root anchor", async () => {
    for (const anchored of [false, true]) {
      const sides = ["bun", "rust"].map((s) => {
        const home = join(dir(`key-${s}-${anchored}`), "home");
        const anchorDir = dir(`key-${s}-${anchored}/root`);
        chmodSync(anchorDir, 0o755);
        return { home, anchor: join(anchorDir, "person-key.pub") };
      });
      await rust.ask("keysNew", { home: sides[1]!.home, anchor: anchored ? sides[1]!.anchor : null });
      const read = async () => same("keyRead", {});
      await read();
      for (const [raw, replace] of [[edRaw, false], [ecRaw, false], [ecRaw, true]] as const) {
        await same("keyWrite", { raw, replace });
        await read();
      }
      if (anchored) {
        for (const side of anchors(sides)) chmodSync(side, 0o666);
        await read();
        for (const side of anchors(sides)) chmodSync(side, 0o644);
        await read();
        await same("rootWrite", { name: "extra", content: "content" });
        await same("rootRead", { name: "extra" });
        await same("rootRead", { name: "absent" });

        const credential = Buffer.from("cred-1").toString("base64url");
        const spki = (ec.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64url");
        const client = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
        const good = { credentialId: credential, publicKey: spki, clientDataJSON: client({ type: "webauthn.create", origin: "https://topics.example.test" }) };
        const inputs = [{}, { ...good, publicKey: "!!" }, { ...good, publicKey: "AAAA" }, { ...good, credentialId: "a".repeat(1025) },
          { ...good, publicKey: (ed.export({ format: "der", type: "spki" }) as Buffer).toString("base64url") },
          { ...good, clientDataJSON: client({ type: "webauthn.get", origin: "https://a.test" }) }, { ...good, clientDataJSON: client({ type: "webauthn.create", origin: "nope" }) },
          { ...good, clientDataJSON: client({ type: "webauthn.create", origin: "http://[::1]" }) }, good, { ...good, credentialId: "c2Vjb25k" }, good];
        for (const input of inputs) await same("passkeyRegister", { input });
        await same("passkeys", {});

        const now = 1_700_000_000_000, payload = "POST /x digest nonce";
        const assertion = (o: { ts?: number; id?: string; flags?: number; rp?: string; type?: string; challenge?: string; origin?: string; tamper?: boolean }) => {
          const auth = Buffer.concat([createHash("sha256").update(o.rp ?? "topics.example.test").digest(), Buffer.from([o.flags ?? 0x05, 0, 0, 0, 1])]);
          const data = Buffer.from(JSON.stringify({ type: o.type ?? "webauthn.get", challenge: o.challenge ?? createHash("sha256").update(payload).digest("base64url"), origin: o.origin ?? "https://topics.example.test" }));
          const sig = sign("sha256", Buffer.concat([auth, createHash("sha256").update(data).digest()]), ec.privateKey);
          if (o.tamper) sig[sig.length - 1]! ^= 1;
          return [o.ts ?? now, "nonce1", o.id ?? credential, auth.toString("base64url"), data.toString("base64url"), sig.toString("base64url")].join(".");
        };
        const headers = [assertion({}), assertion({ ts: now - 61_000 }), assertion({ id: "bm9wZQ" }), assertion({ flags: 0x01 }), assertion({ rp: "other.test" }), assertion({ type: "webauthn.create" }),
          assertion({ challenge: "x" }), assertion({ origin: "https://evil.test" }), assertion({ tamper: true }), "a.b", `${assertion({})}.x`, ""];
        for (const header of headers) {
          const ts = Number(header.split(".")[0]);
          await same("passkeyAssert", { header, payload, ts, now });
        }
      } else {
        await same("passkeys", {});
      }
    }
  });
  test("an anchor that is not root's alone is not trusted", async () => {
    const me = process.getuid?.() ?? 0;
    const d = dir("anchor2");
    chmodSync(d, 0o755);
    const anchor = join(d, "person-key.pub");
    writeFileSync(anchor, `${ecRaw}\n`, { mode: 0o644 });
    const passkeys = join(d, "person-passkeys");
    writeFileSync(passkeys, `abc:def:topics.example.test`, { mode: 0o644 });
    const look = async (owner: number) => {
      await rust.ask("keysNew", { home: d, anchor, owner });
      const found = said<string | null>();
      expect(await rust.ask("keyRead", {})).toEqual(found);
      await same("passkeys", {});
      return found;
    };
    expect(await look(me)).toBe(ecRaw);
    // Written by a process of the user, not by the trusted owner.
    expect(await look(me + 4242)).toBeNull();
    chmodSync(d, 0o777);
    expect(await look(me)).toBeNull();
    chmodSync(d, 0o755);
    rmSync(anchor);
    writeFileSync(join(d, "real"), `${ecRaw}\n`, { mode: 0o644 });
    symlinkSync(join(d, "real"), anchor);
    expect(await look(me)).toBeNull();
    // The administrator prompt not confirmed: the passkey is not registered.
    rmSync(passkeys);
    await rust.ask("keysNew", { home: d, anchor, confirm: false, owner: me });
    const spki = (ec.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64url");
    const input = { credentialId: "Y3JlZA", publicKey: spki, clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.create", origin: "https://topics.example.test" })).toString("base64url") };
    await same("passkeyRegister", { input });
    await same("passkeys", {});
    for (const platform of ["linux", "darwin"]) {
      await same("rootAnchor", { platform });
    }
  });
  test("changes of the key are observed once", async () => {
    await rust.ask("keysNew", { home: dir("observe"), anchor: null });
    const first = await rust.ask("keyObserve", {});
    expect(first[1]).toBeNull();
    // Both now hold "no key": the same sequence from here.
    for (const raw of [edRaw, edRaw, ecRaw, null]) {
      await same("keyObserve", { raw });
    }
  });
  test("the one-time code", async () => {
    const d = dir("code");
    const previous = process.env.TOPICS_PERSON_KEY_CODE_COMMAND;
    const script = join(d, "deliver.js");
    writeFileSync(script, `require("node:fs").writeFileSync(process.argv[2], require("node:fs").readFileSync(0, "utf8"));`);
    for (const command of [undefined, "false", "cat > SIDE", `"${process.execPath}" "${script}" SIDE`]) {
      const files = [join(d, "bun"), join(d, "rust")];
      const forSide = (i: number) => command?.replace("SIDE", files[i]!);
      await rust.ask("codeNew", { command: forSide(1) });
      const send = (now: number) => same("codeSend", { now });
      await send(1000);
      await send(2000);
      const code = () => (command?.includes("SIDE") ? readFileSync(files[1]!, "utf8") : "000000");
      // The code this side sent itself, not the one Bun sent when the answers were recorded.
      const consume = (now: number, other: unknown) => same("codeConsume", { code: other, now });
      let b = code();
      expect(b).toMatch(/^\d{6}$/);
      await consume(3000, 5);
      await consume(3000, b);
      await consume(3000, b);
      await send(40_000);
      b = code();
      for (let i = 0; i < 5; i++) await consume(41_000, "nope");
      await consume(41_000, b);
      await send(80_000);
      b = code();
      await consume(80_000 + 600_001, b);
    }
    if (previous === undefined) delete process.env.TOPICS_PERSON_KEY_CODE_COMMAND; else process.env.TOPICS_PERSON_KEY_CODE_COMMAND = previous;
  });
});

describe("connections registry", () => {
  test("a new row from a body", async () => {
    const ok = { name: " gh ", checkCommand: ["a"], renewCommand: ["b"] };
    for (const body of [null, 3, {}, ok, { ...ok, name: " " }, { ...ok, checkCommand: [] }, { ...ok, renewCommand: ["", "x"] }, { ...ok, kind: "oauth", usedBy: 4, account: " me " }, { ...ok, kind: "browser-session", site: " Example.TEST " }, { ...ok, kind: "cli-token", site: "x" }]) {
      await same("connectionNew", { body });
    }
  });
  test("rounds: renewal, recovery, the person called once", async () => {
    const d = dir("conn");
    const now = Date.parse("2026-03-01T12:00:00Z");
    const row = (id: string, extra: object = {}) => ({ id, name: id, kind: "cli-token", checkCommand: [`check-${id}`], renewCommand: [`renew-${id}`], usedBy: "", status: "valid", expiresAt: null, lastCheckAt: null, lastRenewAt: "2026-03-01T11:00:00.000Z", failedRounds: 0, ...extra });
    const rows = [row("fresh"), row("stale", { lastRenewAt: "2026-02-01T00:00:00Z" }), row("never", { lastRenewAt: null }), row("soon"), row("later"), row("broken"), row("twice", { status: "expired", failedRounds: 1 }), row("back", { status: "needs-person", failedRounds: 4 }), row("throws"), row("odd", { lastRenewAt: "whenever", extra: { kept: true } })];
    const ok = (expiresAt?: string) => ({ code: 0, stdout: expiresAt ? `noise\n{"expiresAt":"${expiresAt}"}\n` : "fine" });
    const script: Record<string, any[]> = {
      "check-fresh": [ok()], "check-stale": [ok()], "renew-stale": [{ code: 0 }], "check-never": [ok()], "renew-never": [{ code: 1 }],
      "check-soon": [ok("2026-03-01T20:00:00Z"), ok("2026-04-01T00:00:00Z")], "renew-soon": [{ code: 0 }], "check-later": [ok("2026-09-01")],
      "check-broken": [{ code: 1 }, ok()], "renew-broken": [{ code: 0 }], "check-twice": [{ code: 1 }], "renew-twice": [{ code: 1 }],
      "check-back": [ok("not a date")], "check-throws": [{ throw: true }], "renew-throws": [{ throw: true }], "check-odd": [ok()],
    };
    const file = [join(d, "bun.json"), join(d, "rust.json")];
    for (const f of file) writeFileSync(f, JSON.stringify(rows));
    await same("connectionsRound", { script, file: file[1], now });
    for (const text of ["{", "{}", "[1]"]) {
      writeFileSync(file[0]!, text);
      await same("connectionsLoad", { file: file[0] });
    }
  });
  test("a second round does not call the person again; Renew forces the renewal", async () => {
    const d = dir("conn2");
    const now = Date.parse("2026-03-01T12:00:00Z");
    const row = { id: "x", name: "x", kind: "cli-token", checkCommand: ["check-x"], renewCommand: ["renew-x"], usedBy: "", status: "valid", expiresAt: null, lastCheckAt: null, lastRenewAt: "2026-03-01T11:00:00.000Z", failedRounds: 0 };
    const file = [join(d, "bun.json"), join(d, "rust.json")];
    for (const f of file) writeFileSync(f, JSON.stringify([row]));
    const needs: string[] = [];
    for (let round = 0; round < 3; round++) {
      const want = said<{ needs: string[] }>();
      needs.push(...want.needs);
      expect(await rust.ask("connectionsRound", { script: {}, file: file[1], now })).toEqual(want);
    }
    expect(needs).toEqual(["x"]);
    for (const [force, renewCode] of [[true, 0], [true, 1], [false, 0]] as const) {
      await same("connectionProcess", { row, force, renewCode, now });
    }
  });
  test("the real runner", async () => {
    for (const argv of [["/bin/sh", "-c", "echo out; exit 4"], ["/bin/true"]]) {
      await same("processRunner", { argv });
    }
    expect((await rust.ask("processRunner", { argv: ["/nope/x"] })).error).toBeDefined();
  });
});

describe("delegated revocation retry", () => {
  const schema = `
    CREATE TABLE delegated_node_requests(id TEXT, direction TEXT, base_url TEXT, remote_request_id TEXT, claim_secret TEXT, capability_id TEXT, authorization_id TEXT, state TEXT, revoke_pending INT, last_error TEXT, updated_at INT);
    CREATE TABLE delegated_node_runs(run_id TEXT, authorization_id TEXT, cancel_confirmed_at INT, cancel_error TEXT);
    CREATE TABLE tasks(id TEXT, project_id TEXT);
    INSERT INTO tasks VALUES ('r-ok','p'),('r-live','p'),('r-blocked','p'),('r-500','p'),('r-none','p'),('r-throw','p'),('r-409','p');`;
  const request = (db: Database, id: string, direction: string, extra: Partial<Record<string, unknown>> = {}) => {
    const r: any = { base_url: "http://node.test", remote_request_id: "rr", claim_secret: "claim", capability_id: null, authorization_id: `a-${id}`, last_error: null, updated_at: 0, ...extra };
    db.query("INSERT INTO delegated_node_requests VALUES (?,?,?,?,?,?,?,'active',1,?,?)").run(id, direction, r.base_url, r.remote_request_id, r.claim_secret, r.capability_id, r.authorization_id, r.last_error, r.updated_at);
  };
  test("ticks: origin and node side, backoff, terminal block", async () => {
    const board = { "r-ok": { status: 204 }, "r-live": { status: 409, body: { code: "blocks_live_dependent" } }, "r-blocked": { status: 409, body: { code: "locked" } }, "r-409": { status: 409 }, "r-500": { status: 500 }, "r-none": {}, "r-throw": { throw: "net down" } } as Record<string, any>;
    const fill = (db: Database) => {
      db.exec(schema);
      request(db, "o1", "origin");
      request(db, "o2", "origin", { base_url: null });
      for (const run of Object.keys(board)) {
        request(db, run, "node");
        db.query("INSERT INTO delegated_node_runs VALUES (?,?,NULL,NULL)").run(run, `a-${run}`);
      }
      request(db, "gone", "node");
      db.query("INSERT INTO delegated_node_runs VALUES ('no-task','a-gone',NULL,NULL)").run();
      request(db, "recent", "origin", { last_error: "Error: x", updated_at: 999_000 });
      request(db, "waiting", "origin", { last_error: "blocked:x", updated_at: 900_000 });
    };
    for (const revokeFails of [undefined, "refused"]) {
      const bunDb = new Database(":memory:");
      const file = join(dir("revoke"), `${revokeFails ?? "ok"}.db`);
      const rustDb = new Database(file);
      fill(bunDb); fill(rustDb); rustDb.close();
      const calls: unknown[] = [];
      let now = 1_000_000;
      const TABLES = ["delegated_node_requests", "delegated_node_runs"];
      for (const options of [{}, { force: true }, { requestId: "o2", force: true }, {}]) {
        calls.length = 0;
        await same("revocation", { db: file, board, revokeFails, now, ...options });
        const rows = said<unknown[]>();
        const after = new Database(file);
        expect(TABLES.map((table) => after.query(`SELECT * FROM ${table}`).all())).toEqual(rows as never);
        after.close();
        now += 700_000;
      }
      bunDb.close();
    }
  });
});

describe("delegated revocation retry, overlapping", () => {
  test("overlapping ticks share one pass", async () => {
    const schema = `
      CREATE TABLE delegated_node_requests(id TEXT, direction TEXT, base_url TEXT, remote_request_id TEXT, claim_secret TEXT, capability_id TEXT, authorization_id TEXT, state TEXT, revoke_pending INT, last_error TEXT, updated_at INT);
      CREATE TABLE delegated_node_runs(run_id TEXT, authorization_id TEXT, cancel_confirmed_at INT, cancel_error TEXT);
      INSERT INTO delegated_node_requests VALUES ('req','origin','https://node.test','remote','claim','cap',NULL,'revoked',1,NULL,0);`;
    const bunDb = new Database(":memory:");
    bunDb.exec(schema);
    const file = join(dir("overlap"), "o.db");
    const rustDb = new Database(file);
    rustDb.exec(schema);
    rustDb.close();
    await same("revocationOverlap", { db: file, now: 1000 });
    bunDb.close();
  });
});

describe("model proxy", () => {
  test("tokens: mint, resolve, revoke", async () => {
    const d = [dir("tok-bun"), dir("tok-rust")];
    for (const id of ["m1", "a/b", "", "x".repeat(129)]) {
      await same("tokenPath", { dir: d[1], id });
    }
    // A token Bun minted, with the file it left: Rust reads the same store.
    const bun = said<{ token: string; file: string; text: string }>();
    mkdirSync(dirname(join(d[0]!, bun.file)), { recursive: true });
    writeFileSync(join(d[0]!, bun.file), bun.text, { mode: 0o600 });
    const other = (await rust.ask("tokenMint", { dir: d[1], id: "m1" })).ok;
    expect(other).toMatch(/^tmt_[A-Za-z0-9_-]{43}$/);
    expect(await rust.ask("tokenFor", { dir: d[0], token: bun.token })).toBe("m1");
    // And Rust writes what Bun reads: the same name, the hash in the same shape.
    const hashed = (token: string) => `${createHash("sha256").update(token).digest("hex")}\n`;
    expect(bun.text).toBe(hashed(bun.token));
    expect(readFileSync(join(d[1]!, bun.file), "utf8")).toBe(hashed(other));
    await same("tokenFor", { dir: d[0], token: "wrong" });
    await same("tokenFor", { dir: join(root, "none"), token: bun.token });
    for (const id of ["m1", "m1", "no/pe"]) await same("tokenRevoke", { dir: d[0], id });
    for (const raw of [undefined, "", "0", "1", "65535", "65536", "1.5", "abc", " 80 "]) await same("proxyPort", { env: { TOPICS_MODEL_PROXY_PORT: raw } });
  });
  test("only the hash is on disk, owner only; minting again revokes", async () => {
    const d = dir("tok-again");
    const first = (await rust.ask("tokenMint", { dir: d, id: "m1" })).ok;
    const file = said<string>();
    expect([readFileSync(file, "utf8").includes(first), /^[0-9a-f]{64}$/.test(readFileSync(file, "utf8").trim()), statSync(file).mode & 0o777]).toEqual([false, true, 0o600]);
    const second = (await rust.ask("tokenMint", { dir: d, id: "m1" })).ok;
    for (const token of [first, second]) await same("tokenFor", { dir: d, token });
    await same("tokenPath", { dir: d, id: "../x" });
  });
  test("the listener against a scripted upstream", async () => {
    const stateDir = dir("proxy");
    const mint = async (id: string) => (await rust.ask("tokenMint", { dir: stateDir, id })).ok as string;
    const token = await mint("node1"), gone = await mint("gone"), revoked = await mint("revoked");
    await rust.ask("tokenRevoke", { dir: stateDir, id: "revoked" });
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json", "anthropic-beta": "a, b", cookie: "c=1", te: "x", "x-custom": "y", "user-agent": "t", accept: "*/*", "accept-encoding": "gzip" };
    const body = JSON.stringify({ model: "claude-test", stream: true });
    const sse = { status: 200, headers: { "content-type": "text/event-stream", "content-length": "999", "x-up": "1", connection: "keep-alive" }, body: "data: 1\n\ndata: 2\n\n" };
    const base = { path: "/v1/messages?beta=true", method: "POST", headers: auth, body, script: { access: "at", renewed: "at2", machines: ["node1"], answers: [sse] } };
    const requests: any[] = [
      base,
      { ...base, path: "/v1/messages/count_tokens" },
      { ...base, path: "/v1/complete" },
      { ...base, method: "GET", body: undefined },
      { ...base, headers: {} },
      { ...base, headers: { "x-api-key": ` ${token} `, accept: "*/*", "user-agent": "t" } },
      { ...base, headers: { ...auth, authorization: `Bearer ${gone}` } },
      { ...base, body: "x".repeat(2000) },
      { ...base, body: "{" },
      { ...base, body: '{"model":"gpt"}' },
      { ...base, body: "null" },
      { ...base, script: { ...base.script, access: null } },
      { ...base, script: { ...base.script, answers: [{ status: 401, body: "no" }, sse] } },
      { ...base, script: { ...base.script, renewed: null, answers: [{ status: 401, body: "no" }] } },
      { ...base, script: { ...base.script, answers: [{ throw: "down" }] } },
      // model-proxy.test.ts: wrong and revoked token, a second 401, every other path or method.
      { ...base, headers: { ...auth, authorization: "Bearer tmt_not-the-token" } },
      { ...base, headers: { ...auth, authorization: `Bearer ${revoked}` } },
      { ...base, script: { ...base.script, answers: [{ status: 401, body: "first" }, { status: 401, body: "second" }, sse] } },
      ...["GET /api/topics", "POST /api/topics", "GET /", "GET /v1/messages", "POST /v1/messages/batches", "POST /v1/messages/count_tokens/x", "POST /__daemon/state", "POST /api/machines/m1/model-token", "DELETE /v1/messages"]
        .map((line) => ({ ...base, method: line.split(" ")[0], path: line.split(" ")[1], body: line.startsWith("GET") ? undefined : body })),
      // primary-role.test.ts: a stale epoch is refused before the token is looked at.
      { ...base, headers: { "x-epoch": "1" }, script: { ...base.script, staleBelow: 2 } },
      { ...base, headers: { ...auth, "x-epoch": "2" }, script: { ...base.script, staleBelow: 2 } },
      { ...base, timed: true, script: { ...base.script, answers: [{ status: 200, headers: { "content-type": "text/event-stream" }, chunks: ["data: 1\n\n", "data: 2\n\n"], gapMs: 600 }] } },
    ];
    for (const c of requests) {
      const bun = said<any>();
      const script = { ...c.script, ...(said<{ url: string; beta: string }>()) };
      const answer = await rust.ask("proxy", { ...c, stateDir, cap: 1024, script, headers: c.headers });
      // What each client adds on its own.
      const tidy = (r: any) => ({ ...r, sent: r.sent.map((s: any) => ({ ...s, headers: Object.fromEntries(Object.entries(s.headers).filter(([k]) => !["user-agent", "accept"].includes(k))) })) });
      expect({ path: c.path, ...tidy(answer) }).toEqual({ path: c.path, ...tidy(bun) });
    }
  });
});

describe("public profile", () => {
  const stats = (n: number, extra: object = {}) => ({
    sessions: { total: n, open: n / 3 }, tasks: { done: n, total: n * 10 }, tokens: { total: n * 1000 }, agentHours: n / 7, projects: 1250,
    activity: { firstSeen: "2025-03-15T12:00:00.000Z", last30: [{ date: "a", tokens: 0 }, { date: "b", tokens: 3 }, { date: "c", tokens: 7 }], activeDays: 3, streakDays: 2 },
    cost: { measuredUsd: 1.005, uncertainRows: 4 }, ...extra,
  });
  test("page, token and failures", async () => {
    const empty = { activity: { firstSeen: null, last30: [], activeDays: 0, streakDays: 0 }, cost: { measuredUsd: 0, uncertainRows: 0 } };
    const sources = [
      ...[0, 7, 999, 1000, 1050, 9999, 10_000, 12_345, 999_999, 1_000_000, 2_250_000_000].map((n, i) => ({ settings: { profileShareToken: "tk", profilePublishCost: i % 2 === 0 }, stats: stats(n), owner: i % 3 === 0 ? null : `A <"b"> & 'c'` })),
      { settings: { profileShareToken: "tk" }, stats: stats(1, empty), owner: "" },
      { settings: { profileShareToken: "tk" }, stats: null, owner: null },
      { settings: {}, stats: stats(1), owner: null },
    ];
    for (const source of sources) {
      for (const [path, method] of [["/public/profile/tk", "GET"], ["/public/profile/tk", "HEAD"], ["/public/profile/no", "GET"], ["/public/profile/", "GET"], ["/public/profile/tk", "POST"], ["/x", "GET"]]) {
                const bun = said<any>();
        const got = await rust.ask("profile", { source, path, method });
        if (bun && !bun.headers["content-type"]) bun.headers["content-type"] = got.headers["content-type"];
        expect(got).toEqual(bun);
      }
    }
  });
});
