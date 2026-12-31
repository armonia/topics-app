/**
 * The truth table of the access gate, on the Bun server. The same
 * `tests/gate-table/table.json` is run on the Rust gate by
 * `cargo test --manifest-path native/gate/Cargo.toml`: a change of rule here
 * turns this red, and recording it again turns the Rust side red until it follows.
 *
 * Record: `TOPICS_GATE_RECORD=1 bun test tests/unit/gate-truth-table.test.ts`.
 *
 * @covers RUSTSRV-04
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import { readBodies, SCHEMA_FILE, withBunGate, type GateRequest, type Verdict, type World } from "../gate-table/bun-gate";
import { callers, cases, world } from "../gate-table/cases";

const ROOT = resolve(import.meta.dir, "../..");
const TABLE = join(ROOT, "tests/gate-table/table.json");
const record = process.env.TOPICS_GATE_RECORD === "1";

/** Every table the gate reads. A new one goes here, or the two sides read different databases. */
const TABLES = ["devices", "people", "installation_owners", "orgs", "org_members", "principals_rev", "screen_devices", "node_devices", "delegated_node_authorizations", "grants", "tasks", "projects"];

function migratedSchema(): string {
  const db = new Database(":memory:");
  const log = console.log;
  console.log = () => {};
  try {
    runMigrations(db, ROOT);
  } finally {
    console.log = log;
  }
  const sql = TABLES.map((name) => (db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string }).sql);
  db.close();
  // Comments of the migrations stay out: they are not the schema.
  return sql.map((s) => `${s.replace(/--[^\n]*/g, "").replace(/[ \t]+$/gm, "").replace(/\n{2,}/g, "\n")};\n`).join("\n");
}

/**
 * The file: who asks is written once (`callers`), and a case names it (`c`) and
 * adds what is its own (`q`). A refusal's body is `{error, code}`: the code is
 * in the verdict, so only the message is written (`e.error`).
 */
interface Row { n: string; c?: string; q: Partial<GateRequest>; e: Omit<Verdict, "body"> & { error?: string } }
interface Table { world: World; callers: typeof callers; cases: Row[] }

async function answerOnBun(): Promise<Table> {
  const asked = cases();
  const answers = withBunGate(world, (run) => asked.map(({ name, caller, ...own }) => ({ name, caller, own, verdict: run({ ...(caller ? callers[caller] : {}), ...own } as GateRequest) })));
  await readBodies();
  const rows = answers.map(({ name, caller, own, verdict: { body, ...e } }): Row => {
    const refusal = body === undefined ? null : (JSON.parse(body) as { error: string; code: string });
    // The exact bytes: the Rust side rebuilds them from the code and the message.
    if (refusal) expect(body, name).toBe(JSON.stringify({ error: refusal.error, code: refusal.code }));
    return { n: name, ...(caller ? { c: caller } : {}), q: own, e: refusal ? { ...e, error: refusal.error } : e };
  });
  return { world, callers, cases: rows };
}

test("the schema the table runs on is the one the migrations build", () => {
  const schema = migratedSchema();
  if (record) writeFileSync(SCHEMA_FILE, schema);
  expect(readFileSync(SCHEMA_FILE, "utf8")).toBe(schema);
});

describe("the gate of the Bun server", () => {
  test("answers the truth table as recorded", async () => {
    const answered = await answerOnBun();
    if (record) {
      const { cases: rows, ...head } = answered;
      writeFileSync(TABLE, `${JSON.stringify(head).slice(0, -1)},\n"cases":[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]}\n`);
    }
    const recorded = JSON.parse(readFileSync(TABLE, "utf8")) as Table;
    expect(answered).toEqual(recorded);
  });

  test("never makes a node of a guest, whatever it calls itself", () => {
    const { cases: recorded } = JSON.parse(readFileSync(TABLE, "utf8")) as Table;
    const guest = recorded.find((c) => c.n === "a guest calling the run routes as a server")!;
    expect(guest.e.effects).toBeUndefined();
    expect(guest.e.verdict).toBe("403 guest_forbidden");
  });

  /** Rules read off the recorded table, so that recording a hole again does not hide it. */
  test("never records a way in that the roles do not have", () => {
    const { cases: recorded } = JSON.parse(readFileSync(TABLE, "utf8")) as Table;
    const allowed = (who: string) => recorded.filter((c) => c.c === who && c.e.verdict === "allow" && c.q.method !== "OPTIONS")
      .map((c) => ({ method: c.q.method!, path: new URL(`http://localhost${c.q.target}`).pathname }));
    const gated = (path: string) => /^\/(api|preview|media|uploads)\/|^\/ws(\/|$)/.test(path);
    const exempt = /^\/api\/(auth\/(pair\/(request|status)|session)|billing\/webhook|nodes\/(primary\/confirm|delegated-requests(\/.+)?))$/;

    for (const who of ["stranger", "forwarded", "unknownToken", "noPeer", "expired", "revoked", "daemonWrong", "delegatedWrongCapability", "delegatedLapsed", "tunnel"]) {
      expect(allowed(who).filter((r) => gated(r.path) && !exempt.test(r.path)), who).toEqual([]);
    }
    expect(allowed("screen").filter((r) => gated(r.path) && !exempt.test(r.path)).map((r) => r.path).sort()).toEqual(["/api/system/screen-data", "/api/system/screen-sessions"]);
    expect(allowed("node").filter((r) => gated(r.path) && !exempt.test(r.path)).filter((r) => !/^\/api\/(nodes|system\/machine-|version$|providers\/snapshot$|disk-space\/map$)/.test(r.path))).toEqual([]);
    for (const who of ["guest", "orgGuest", "noPerson", "gonePerson", "blockedOrg", "tunnelGuest", "guestNode"]) {
      expect(allowed(who).filter((r) => r.path.startsWith("/ws/")), who).toEqual([]);
      expect(allowed(who).map((r) => r.path), who).not.toContain("/api/topics");
      expect(allowed(who).filter((r) => r.path.startsWith("/api/system/")), who).toEqual([]);
    }
  });
});
