/**
 * Who may change what in `server/routes/auth.ts`: the owner role, a person's
 * name and email, and the single approval of a pairing request. Real migrations
 * on an in-memory SQLite, as in `auth-routes.test.ts`.
 *
 * @covers ORG-OWNER-01 @covers PERSON-EDIT-01 @covers PAIR-ONCE-01 @covers PAIR-PERSON-01
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createAuthRouter, __resetLiveSocketsForTests, __resetPendingForTests } from "../../server/routes/auth";
import { alterMigrationsAfter, TASKS_DDL } from "../../server/db/test-schema";

const ROOT = join(import.meta.dir, "..", "..");

beforeEach(() => {
  __resetLiveSocketsForTests();
  __resetPendingForTests();
});

function freshDbWithPeople(): Database {
  const db = new Database(":memory:");
  db.run(TASKS_DDL);
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT, updated_at INTEGER)");
  const later = alterMigrationsAfter("084-people-orgs.sql", ["orgs", "people", "devices", "grants", "task_shares"], ROOT);
  for (const m of ["080-devices.sql", "082-task-shares.sql", "083-grants.sql", "084-people-orgs.sql", ...later]) {
    db.run(readFileSync(join(ROOT, "runtime", "db", "migrations", m), "utf8"));
  }
  return db;
}

function createCtx(db: Database, opts: { deviceId?: string } = {}) {
  const ctx = {
    db,
    json: (data: unknown, status = 200) => Response.json(data, { status }),
    readJSON: (req: Request) => req.json().catch(() => null),
    broadcast: () => {},
    requestIdentity: () => (opts.deviceId ? { deviceId: opts.deviceId } : null),
    requestIp: () => null,
  } as never;
  return { ctx };
}

function call(router: ReturnType<typeof createAuthRouter>, path: string, method = "GET", opts: { body?: unknown } = {}) {
  const url = new URL(`http://127.0.0.1:3333${path}`);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return router(req, url, url.pathname, method) as Promise<Response | null>;
}

describe("auth routes · ownership, profiles and single-use pairing", () => {
  function db084(): Database {
    const db = freshDbWithPeople();
    const person = (id: string) =>
      db.run("INSERT INTO people (id, display_name, email, created_at, origin, rev, updated_at) VALUES (?,?,?,1,'local',0,1)", [id, id, `${id}@example.com`]);
    person("alice");
    person("bob");
    db.run("INSERT INTO orgs (id, name, created_at, origin, rev, updated_at) VALUES ('team','Team',9,'local',0,9)");
    db.run("INSERT INTO org_members (org_id, person_id, role, joined_at, rev, updated_at) VALUES ('team','alice','owner',9,0,9)");
    return db;
  }
  const serverOwner = (db: Database) =>
    (db.query("SELECT person_id AS id FROM installation_owners WHERE is_default = 1").get() as { id: string }).id;
  const join_ = (db: Database, personId: string, role: string) =>
    db.run("INSERT INTO org_members (org_id, person_id, role, joined_at, rev, updated_at) VALUES ('team',?,?,9,0,9)", [personId, role]);
  const roleOf = (db: Database, personId: string) =>
    db.query("SELECT role, local_blocked_at AS blocked FROM org_members WHERE org_id = 'team' AND person_id = ?").get(personId) as { role: string; blocked: number | null };
  const asPerson = (db: Database, personId: string) => {
    db.run("INSERT INTO devices (id, name, token_hash, created_at, role, person_id) VALUES (?, 'Phone', ?, 1, 'guest', ?)", [`d-${personId}`, `h-${personId}`, personId]);
    return createAuthRouter(createCtx(db, { deviceId: `d-${personId}` }).ctx);
  };
  const answer = async (r: Response | null) => ({ status: r!.status, body: await r!.json() as Record<string, unknown> });

  test("the owner role is given and taken by an owner", async () => {
    const db = db084();
    const me = serverOwner(db);
    join_(db, me, "admin");
    const router = createAuthRouter(createCtx(db).ctx);
    const patch = async (personId: string, role: string) =>
      answer(await call(router, "/api/auth/orgs/team/members", "PATCH", { body: { personId, role } }));

    expect(await patch(me, "owner")).toEqual({ status: 403, body: { error: "not_org_owner" } });
    join_(db, "bob", "owner");
    expect(await patch("alice", "member")).toEqual({ status: 403, body: { error: "not_org_owner" } });
    expect(roleOf(db, me).role).toBe("admin");
    expect(roleOf(db, "alice").role).toBe("owner");
    // What an admin may still do is unchanged.
    expect((await patch(me, "member")).status).toBe(200);
  });

  test("removing and restoring an owner take an owner", async () => {
    const db = db084();
    join_(db, serverOwner(db), "admin");
    join_(db, "bob", "owner");
    const router = createAuthRouter(createCtx(db).ctx);

    expect(await answer(await call(router, "/api/auth/orgs/team/members?personId=alice", "DELETE")))
      .toEqual({ status: 403, body: { error: "not_org_owner" } });
    expect(roleOf(db, "alice").blocked).toBeNull();

    db.run("UPDATE org_members SET local_blocked_at = 7 WHERE org_id = 'team' AND person_id = 'bob'");
    expect(await answer(await call(router, "/api/auth/orgs/team/members", "POST", { body: { personId: "bob" } })))
      .toEqual({ status: 403, body: { error: "not_org_owner" } });
    expect(roleOf(db, "bob").blocked).toBe(7);
  });

  test("an owner manages the owner role", async () => {
    const db = db084();
    join_(db, serverOwner(db), "owner");
    join_(db, "bob", "member");
    const router = createAuthRouter(createCtx(db).ctx);
    const patch = async (role: string) =>
      (await call(router, "/api/auth/orgs/team/members", "PATCH", { body: { personId: "bob", role } }))!.status;

    expect(await patch("owner")).toBe(200);
    expect(await patch("member")).toBe(200);
    expect(await patch("owner")).toBe(200);
    expect((await call(router, "/api/auth/orgs/team/members?personId=bob", "DELETE"))!.status).toBe(200);
    expect((await call(router, "/api/auth/orgs/team/members", "POST", { body: { personId: "bob" } }))!.status).toBe(200);
    expect(roleOf(db, "bob")).toEqual({ role: "owner", blocked: null });
  });

  test("an organisation keeps its only owner", async () => {
    const db = db084();
    const router = asPerson(db, "alice");

    expect(await answer(await call(router, "/api/auth/orgs/team/members?personId=alice", "DELETE")))
      .toEqual({ status: 400, body: { error: "last_owner" } });
    expect(roleOf(db, "alice").blocked).toBeNull();
  });

  test("people edit their own name and email", async () => {
    const db = db084();
    const router = asPerson(db, "alice");
    const bob = () => db.query("SELECT display_name AS name, email FROM people WHERE id = 'bob'").get();

    expect(await answer(await call(router, "/api/auth/people/bob", "PATCH", { body: { name: "Other name", email: "x@example.com" } })))
      .toEqual({ status: 403, body: { error: "not_server_owner" } });
    expect(bob()).toEqual({ name: "bob", email: "bob@example.com" });
    expect((await call(router, "/api/auth/people/alice", "PATCH", { body: { name: "Alice B", email: null } }))!.status).toBe(200);
    expect(db.query("SELECT display_name AS name, email FROM people WHERE id = 'alice'").get()).toEqual({ name: "Alice B", email: null });
  });

  test("the server owner changes anybody's name and email", async () => {
    const db = db084();
    const router = createAuthRouter(createCtx(db).ctx);
    expect((await call(router, "/api/auth/people/bob", "PATCH", { body: { name: "Robert" } }))!.status).toBe(200);
    expect(db.query("SELECT display_name AS name FROM people WHERE id = 'bob'").get()).toEqual({ name: "Robert" });
  });

  const ask = async (router: ReturnType<typeof createAuthRouter>) =>
    ((await (await call(router, "/api/auth/pair/request", "POST"))!.json()) as { requestId: string }).requestId;
  const devices = (db: Database) => (db.query("SELECT COUNT(*) AS n FROM devices").get() as { n: number }).n;

  test("a pairing request has one approval", async () => {
    const db = db084();
    const router = createAuthRouter(createCtx(db).ctx);
    const requestId = await ask(router);
    const approve = () => call(router, "/api/auth/pair/approve", "POST", { body: { requestId } });

    const [first, second] = await Promise.all([approve(), approve()]);
    expect([first!.status, second!.status].sort()).toEqual([200, 404]);
    expect(await answer(await approve())).toEqual({ status: 404, body: { error: "pairing_expired" } });
    expect(devices(db)).toBe(1);
  });

  test("an unknown or removed person id is answered with an error", async () => {
    const db = db084();
    db.run("UPDATE people SET revoked_at = 5 WHERE id = 'bob'");
    const router = createAuthRouter(createCtx(db).ctx);
    const requestId = await ask(router);
    const approve = async (personId?: string) =>
      answer(await call(router, "/api/auth/pair/approve", "POST", { body: { requestId, personId } }));

    expect(await approve("nobody")).toEqual({ status: 404, body: { error: "unknown_person" } });
    expect(await approve("bob")).toEqual({ status: 400, body: { error: "person_revoked" } });
    expect(devices(db)).toBe(0);
    expect((await approve("alice")).status).toBe(200);
    expect(db.query("SELECT person_id AS id FROM devices").get()).toEqual({ id: "alice" });
  });

  test("a malformed person id is answered 400", async () => {
    const db = db084();
    const router = createAuthRouter(createCtx(db).ctx);
    const requestId = await ask(router);

    for (const personId of [123, {}, "", [], false]) {
      expect(await answer(await call(router, "/api/auth/pair/approve", "POST", { body: { requestId, personId } })))
        .toEqual({ status: 400, body: { error: "unknown_person" } });
    }
    expect(devices(db)).toBe(0);
    expect((await call(router, "/api/auth/pair/approve", "POST", { body: { requestId, personId: null } }))!.status).toBe(200);
  });

  test("a denial after the approval is answered as already approved", async () => {
    const db = db084();
    const router = createAuthRouter(createCtx(db).ctx);
    const asked = await (await call(router, "/api/auth/pair/request", "POST"))!.json() as { requestId: string; claim: string };
    const body = { requestId: asked.requestId };
    const deny = async () => answer(await call(router, "/api/auth/pair/deny", "POST", { body }));
    const already = { status: 409, body: { error: "pairing_already_approved" } };
    await call(router, "/api/auth/pair/approve", "POST", { body });

    expect(await deny()).toEqual(already);
    // Also once the new device has collected its session.
    await call(router, `/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
    expect(await deny()).toEqual(already);
    expect(devices(db)).toBe(1);
  });

  test("deleting an organization with an owner takes an owner", async () => {
    const db = db084();
    join_(db, serverOwner(db), "admin");
    const router = createAuthRouter(createCtx(db).ctx);
    const revoked = () => (db.query("SELECT revoked_at AS at FROM orgs WHERE id = 'team'").get() as { at: number | null }).at;

    expect(await answer(await call(router, "/api/auth/orgs/team", "DELETE")))
      .toEqual({ status: 403, body: { error: "not_org_owner" } });
    expect(revoked()).toBeNull();
    db.run("UPDATE org_members SET role = 'owner' WHERE org_id = 'team' AND person_id = ?", [serverOwner(db)]);
    expect((await call(router, "/api/auth/orgs/team", "DELETE"))!.status).toBe(200);
    expect(revoked()).not.toBeNull();
  });
});
