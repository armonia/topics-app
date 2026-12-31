/**
 * @covers RUSTSRV-05
 * Bun against Rust on the same database and the same requests: the routers of
 * `server/routes/{auth,account,people,profile}.ts` and `native/server-people`
 * (through `examples/parity_answer.rs`). Build the driver first:
 *
 *   cargo build --manifest-path native/server-people/Cargo.toml --example parity_answer
 *   bun test ./native/server-people/tests/parity/people.parity.test.ts
 */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../../../scripts/lib/db/db";
import { createAccountRouter } from "../../../../server/routes/account";
import { createAuthRouter } from "../../../../server/routes/auth";
import { createPeopleRouter } from "../../../../server/routes/people";
import { createProfileRouter } from "../../../../server/routes/profile";
import { projectIdForPath } from "../../../../shared/board";

const CRATE = join(import.meta.dir, "..", "..");
const ROOT = join(CRATE, "..", "..");
const BIN = join(process.env.CARGO_TARGET_DIR ?? join(CRATE, "target"), "debug", "examples", "parity_answer");
const T0 = 1_800_000_000_000;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

const PEOPLE = ["own", "hex", "alice", "bob", "carol", "dave", "gone", "shy", "a b", "é/x", "p%25"];
const DEVICES = ["dOwn", "dAlice", "dBob", "dCarol", "dShy", "dPlain", "dRevoked", "dGone", "dScreen", "dNode", "d é"];

function seed(db: Database): void {
  db.run("PRAGMA foreign_keys = OFF");
  for (const table of ["org_members", "installation", "installation_owners", "orgs", "people"]) db.run(`DELETE FROM ${table}`);
  const person = (id: string, name: string, extra: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { id, display_name: name, created_at: T0 - 1000, updated_at: T0 - 1000, ...extra };
    const keys = Object.keys(row);
    db.query(`INSERT INTO people (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...(Object.values(row) as never[]));
  };
  person("own", "Owner", { email: "o@example.invalid", github_login: "own-er", remote_id: "r1", synced_at: T0 - 5, show_email: 1 });
  person("alice", "alice <&\"'>", { email: "a@example.invalid", github_login: "Alice", show_stats: 0 });
  person("bob", "Bob", { show_followers: 0, show_presence: 0, github_login: "bad--login" });
  person("carol", "carol", { show_email: 1, email: "c@example.invalid", github_login: "nofetch" });
  person("dave", "Dave");
  // Text in an integer column, as only a foreign writer would leave it: `Number()` reads it.
  person("hex", "Hex", { show_profile: "0x0", show_stats: "\ufeff0", show_email: "0b1", show_followers: "0o0", show_presence: "Infinity" });
  person("gone", "Gone", { revoked_at: T0 - 50 });
  person("shy", "Shy", { show_profile: 0 });
  person("a b", "Space 😀", { show_profile: 1 });
  person("é/x", "Émile");
  person("p%25", "percent");
  db.run(`INSERT INTO installation_owners (person_id, added_at, is_default) VALUES ('own', ${T0}, 1)`);
  for (const [id, name, revoked] of [["org1", "Org One", null], ["org2", "Org Two", null], ["dead", "Dead", T0]] as const) {
    db.query("INSERT INTO orgs (id, name, created_at, updated_at, revoked_at) VALUES (?,?,?,?,?)").run(id, name, T0, T0, revoked);
  }
  db.run(`INSERT INTO installation (singleton, org_id, created_at) VALUES (1, 'org1', ${T0})`);
  const member = (org: string, p: string, role: string, revoked: number | null = null, blocked: number | null = null) =>
    db.query("INSERT INTO org_members (org_id, person_id, role, joined_at, updated_at, revoked_at, local_blocked_at) VALUES (?,?,?,?,?,?,?)")
      .run(org, p, role, T0, T0, revoked, blocked);
  member("org1", "own", "owner");
  member("org1", "alice", "admin");
  member("org1", "bob", "member");
  member("org1", "dave", "member", T0);
  member("org1", "shy", "member");
  member("org1", "a b", "member");
  member("org2", "carol", "member", null, T0);
  member("org2", "é/x", "member");
  member("dead", "p%25", "owner");
  for (const id of DEVICES) {
    const owner: Record<string, string> = { dOwn: "own", dAlice: "alice", dBob: "bob", dCarol: "carol", dShy: "shy", dRevoked: "alice", dGone: "gone", dNode: "own" };
    db.query("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, revoked_at, person_id, role) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, `name of ${id}`, hash(`tok-${id}`), T0 - 100, id === "dBob" ? null : T0 - 10, id === "dRevoked" ? T0 - 1 : null, owner[id] ?? null, "guest");
  }
  db.run(`INSERT INTO screen_devices (device_id, created_at) VALUES ('dScreen', ${T0})`);
  db.run(`INSERT INTO node_devices (device_id, created_at) VALUES ('dNode', ${T0})`);
  for (const [a, b] of [["alice", "own"], ["own", "carol"], ["shy", "alice"], ["gone", "alice"], ["alice", "shy"], ["a b", "é/x"], ["own", "hex"]]) {
    db.query("INSERT INTO follows (follower_id, followee_id, created_at) VALUES (?,?,?)").run(a, b, T0 - 100 + a.length + b.length);
  }
  for (const [a, b, state, decided] of [["own", "alice", "accepted", T0 - 3], ["bob", "own", "pending", null], ["own", "carol", "declined", T0 - 2],
    ["carol", "own", "declined", T0 - 1], ["shy", "own", "pending", null], ["gone", "own", "pending", null]] as const) {
    db.query("INSERT INTO friendships (requester_id, addressee_id, state, created_at, decided_at) VALUES (?,?,?,?,?)").run(a, b, state, T0 - 500, decided);
  }
  db.query("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?,?,?,?,?,?)")
    .run("uuid-1", "proj", "proj", "/tmp/work/proj é/", "2026-01-01", "2026-01-01");
  const board = projectIdForPath("/tmp/work/proj é/");
  const task = db.query("INSERT INTO tasks (id, project_id, text, created_at, updated_at, status, agent_ms, agent_tokens, agent_cache_read_tokens, completed_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
  task.run("t1", board, "one", "2026-01-01", "2026-01-01", "done", 5_400_000, 12_500, 7, "2027-01-14T10:00:00Z");
  task.run("t2", "uuid-1", "two", "2026-01-01", "2026-01-01", "in_progress", 1, 1, 0, "not a date");
  task.run("t3", "other", "three", "2026-01-01", "2026-01-01", "todo", 0, 0, 0, null);
  const grant = db.query("INSERT INTO grants (id, subject_type, subject_id, resource_type, resource_id, level, granted_at) VALUES (?,?,?,?,?,?,?)");
  let g = 0;
  const give = (st: string, sid: string, rt: string, rid: string, level: string) => grant.run(`g${g++}`, st, sid, rt, rid, level, T0 - 1000 + g);
  give("person", "alice", "task", "t1", "comment");
  give("person", "bob", "task", "t1", "deny");
  give("device", "dRevoked", "task", "t1", "read");
  give("device", "dPlain", "task", "t1", "edit");
  give("org", "org2", "task", "t2", "read");
  give("person", "alice", "project", "uuid-1", "edit");
  give("person", "bob", "project", board, "edit");
  give("person", "carol", "project", board, "read");
  give("person", "carol", "project", "uuid-1", "deny");
  give("person", "a b", "project", board, "comment");
  give("person", "a b", "project", "uuid-1", "edit");
  give("org", "nobody", "project", board, "read");
  give("person", "é/x", "topic", "top 1", "read");
  db.run(`INSERT INTO share_links (ref, key, resource_type, resource_id, created_at, expires_at, revoked_at, opened_count, last_opened_at) VALUES
    ('r1','k','task','t1',${T0 - 9},${T0 + 9},NULL,2,${T0}), ('r2','k','task','t1',${T0 - 8},${T0},${T0},0,NULL), ('r3','k','topic','top 1',${T0},${T0 - 1},NULL,0,NULL)`);
  db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES ('top 1','T','t','s1','2026-01-01','2026-01-01',0), ('top2','T2','t2','s2','2026-01-01','2026-01-01',1)");
  const msg = db.query("INSERT INTO messages (id, session_key, role, timestamp, parent_id, author_person_id, usage_prompt_tokens, usage_completion_tokens, cost_cents, cache_read_tokens) VALUES (?,?,?,?,?,?,?,?,?,?)");
  msg.run("m1", "s1", "user", "2027-01-13T10:00:00.000Z", null, "alice", null, null, null, null);
  msg.run("m2", "s1", "assistant", "2027-01-14T23:59:59.000Z", "m1", null, 900_000, 100_000, 125, 3);
  msg.run("m3", "s1", "user", "2027-01-15T01:00:00.000Z", null, "own", null, null, null, null);
  msg.run("m4", "s1", "assistant", "2027-01-15T01:00:01.000Z", "m3", null, 10, 20, 7, null);
  msg.run("m5", "s1", "assistant", "garbage", "m3", null, 1, 1, 0, 0);
  const gh = db.query("INSERT INTO github_profiles (login, name, public_repos, followers, fetched_at, failed_at) VALUES (?,?,?,?,?,?)");
  gh.run("own-er", "Own <b>", 3, 4, T0 - 1000, null);
  gh.run("alice", "Al", null, null, T0 - 1000, null);
  gh.run("nofetch", null, null, null, null, T0 - 1000);
}

interface Asked {
  method: string;
  path: string;
  query?: string;
  device?: string | null;
  loopback?: boolean;
  cookie?: string | null;
  accountUrl?: string | null;
  now?: number;
}

/** The request as the router sees it: the path as `new URL` leaves it. */
function normalised(a: Asked): Asked {
  const url = new URL(`http://127.0.0.1:3333${a.path}${a.query ? `?${a.query}` : ""}`);
  return { ...a, path: url.pathname, query: url.search.slice(1) || undefined };
}

function requests(): Asked[] {
  const actors: Array<Pick<Asked, "device" | "loopback">> = [{ loopback: true }, { device: null }, ...DEVICES.map((d) => ({ device: d })), { device: "nope" }];
  const ids = [...PEOPLE.map(encodeURIComponent), "nobody", "%zz", "%C3", "", "alice%2Ffollow", "%61lice", "ALICE", "own%00"];
  const gets = [
    "/api/auth/subjects", "/api/auth/me", "/api/auth/orgs", "/api/auth/orgs/org1/members", "/api/auth/orgs/org2/members",
    "/api/auth/orgs/dead/members", "/api/auth/orgs/nope/members", "/api/auth/orgs/%6Frg1/members", "/api/auth/orgs/%zz/members",
    "/api/auth/orgs//members", "/api/auth/account", "/api/friendships", "/api/people", "/api/people?stats=0", "/api/people?stats=0&stats=1",
    "/api/profile/owner", "/api/profile/stats", "/api/profile/banner.svg", "/api/profile/banner.svg?theme=light",
    `/api/profile/banner.svg?name=${encodeURIComponent("<x>&\"' " + "n".repeat(60))}&subtitle=`,
    `/api/profile/banner.svg?name=${encodeURIComponent("é".repeat(47) + "ab")}&subtitle=a+b%2Bc`,
  ];
  const board = projectIdForPath("/tmp/work/proj é/");
  for (const route of ["/api/auth/shares", "/api/auth/share-links"]) {
    gets.push(route);
    for (const type of ["task", "topic", "project", "Task", "", "device"]) {
      for (const id of ["t1", "t2", "t3", "uuid-1", board, "other", "top 1", "nope", "", "%"]) {
        gets.push(`${route}?resourceType=${type}&resourceId=${encodeURIComponent(id)}`);
      }
    }
    gets.push(`${route}?taskId=t1`, `${route}?resourceId=t2&resourceId=t1`);
  }
  for (const id of ids) {
    gets.push(`/api/people/${id}`, `/api/people/${id}/followers`, `/api/people/${id}/following`, `/api/people/${id}/privacy`);
  }
  const out: Asked[] = [];
  for (const actor of actors) {
    for (const full of gets) {
      const [path, query] = full.split("?");
      out.push({ method: "GET", path, query, ...actor });
    }
  }
  for (const accountUrl of ["https://accounts.example.invalid/", " http://x ", "ftp://x", "x", "", "http:", "https://", "\ufeffhttps://x\u00a0"]) {
    out.push({ method: "GET", path: "/api/auth/account", accountUrl, loopback: true });
  }
  const tok = (d: string) => `topics_device=tok-${d}`;
  const cookies = [null, "", "topics_device=", "topics_device=zzz", `a=b; ${tok("dOwn")}`, `${tok("dRevoked")}; ${tok("dOwn")}`,
    ` topics_device =  tok-dAlice `, `TOPICS_DEVICE=tok-dOwn`, `topics_device="tok-dOwn"`, `topics_device=tok-dOwn=`, `topics_device; ${tok("dBob")}`,
    `topics_device=; ${tok("dOwn")}`, ...DEVICES.filter((d) => d !== "d é").map(tok)];
  for (const cookie of cookies) {
    for (const loopback of [true, false]) out.push({ method: "GET", path: "/api/auth/session", cookie, loopback });
  }
  // Writes, in one long pseudo-random history; the same seed gives the same one.
  let s = 7;
  const pick = <T>(list: T[]): T => list[(s = (s * 48271) % 2147483647) % list.length];
  const writers = [{ loopback: true }, { device: "dAlice" }, { device: "dBob" }, { device: "dCarol" }, { device: "dShy" }, { device: "dPlain" }, { device: "dRevoked" }, { device: "dGone" }];
  const targets = ["own", "alice", "bob", "carol", "dave", "gone", "shy", "a%20b", "%C3%A9%2Fx", "p%2525", "nobody", "%zz", ""];
  const gestures: Array<[string, string]> = [["POST", "follow"], ["DELETE", "follow"], ["POST", "friend"], ["DELETE", "friend"], ["POST", "friend/accept"], ["POST", "friend/decline"]];
  for (let i = 0; i < 4000; i++) {
    const [method, verb] = pick(gestures);
    const target = pick(targets);
    out.push({ method, path: `/api/people/${target}/${verb}`, ...pick(writers) });
    if (i % 7 === 0) out.push({ method: "GET", path: pick(["/api/friendships", "/api/people?x", `/api/people/${target}`, `/api/people/${target}/followers`]).split("?")[0], ...pick(writers) });
  }
  return out;
}

const dump = (path: string) => {
  const db = new Database(path);
  const rows = {
    follows: db.query("SELECT * FROM follows ORDER BY follower_id, followee_id").all(),
    friendships: db.query("SELECT * FROM friendships ORDER BY requester_id, addressee_id").all(),
  };
  db.close();
  return rows;
};

test("Rust answers what Bun answers, and leaves the same rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "people-parity-"));
  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  const log = { ...console };
  console.log = console.warn = console.error = () => {};
  try {
    const bunPath = join(dir, "bun.db");
    const rustPath = join(dir, "rust.db");
    const setup = new Database(bunPath);
    runMigrations(setup, ROOT);
    seed(setup);
    setup.close();
    copyFileSync(bunPath, rustPath);

    let now = T0;
    Date.now = () => now;
    globalThis.fetch = (async () => { throw new Error("no network in this test"); }) as never;
    const db = new Database(bunPath);
    let asking: Asked;
    const env: Record<string, string | undefined> = {};
    const matchRoute = (pathname: string, pattern: string) => {
      const want = pattern.split("/");
      const have = pathname.split("/");
      if (want.length !== have.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < want.length; i++) {
        if (want[i].startsWith(":")) params[want[i].slice(1)] = decodeURIComponent(have[i]);
        else if (want[i] !== have[i]) return null;
      }
      return params;
    };
    const ctx = {
      db,
      matchRoute,
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
      errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } }),
      readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
      requestIdentity: () => (asking.device ? { deviceId: asking.device, role: "owner" } : null),
      requestIp: () => (asking.loopback ? "127.0.0.1" : "10.1.2.3"),
      broadcast: () => {},
    } as never;
    const routers = [createAuthRouter(ctx), createAccountRouter(ctx, { env } as never), createPeopleRouter(ctx), createProfileRouter(ctx)];

    const all = requests().map(normalised);
    const bun: unknown[] = [];
    for (const [i, a] of all.entries()) {
      now = T0 + 1000 + i;
      a.now = now;
      asking = a;
      env.TOPICS_ACCOUNT_URL = a.accountUrl ?? undefined;
      const url = new URL(`http://127.0.0.1:3333${a.path}${a.query ? `?${a.query}` : ""}`);
      const req = new Request(url, { method: a.method, headers: a.cookie ? { cookie: a.cookie } : {} });
      try {
        let res: Response | null = null;
        for (const router of routers) {
          res = (await router(req, url, url.pathname, a.method)) as Response | null;
          if (res) break;
        }
        bun.push(res ? { status: res.status, body: await res.text(), cache: res.headers.get("Cache-Control") } : { delegate: true });
      } catch {
        bun.push({ failed: true });
      }
    }
    db.close();
    Date.now = realNow;

    const rust = Bun.spawnSync([BIN, rustPath], { stdin: Buffer.from(all.map((a) => JSON.stringify(a)).join("\n") + "\n"), maxBuffer: 1 << 30 });
    expect(rust.stderr.toString()).toBe("");
    const answers = rust.stdout.toString().trim().split("\n").map((l) => JSON.parse(l));
    expect(answers.length).toBe(all.length);

    // The route table of the slice never hands Rust these, so it delegates them.
    const differences = new Map<string, { asked: Asked; bun: unknown; rust: unknown; count: number }>();
    for (const [i, a] of all.entries()) {
      const r = answers[i];
      if (r.delegate && a.path.endsWith("//members")) continue;
      if (JSON.stringify(r) === JSON.stringify(bun[i])) continue;
      const key = `${a.method} ${a.path.replace(/people\/[^/]*/, "people/:id")} ${(r.status ?? Object.keys(r)[0])}/${(bun[i] as any).status ?? Object.keys(bun[i] as object)[0]}`;
      const seen = differences.get(key);
      if (seen) seen.count++;
      else differences.set(key, { asked: a, bun: bun[i], rust: r, count: 1 });
    }
    log.log(`${all.length} requests, ${differences.size} kinds of difference`);
    expect([...differences.values()].slice(0, 15)).toEqual([]);
    expect(dump(rustPath)).toEqual(dump(bunPath));
  } finally {
    Object.assign(console, log);
    Date.now = realNow;
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
