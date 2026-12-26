// @covers CTX-MEM-02
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { createHandoff, listHandoffs, takeNextHandoff } from "./handoff";
import { createMemoryStoresRouter } from "../routes/memory-stores";

const migrations = join(import.meta.dir, "..", "db", "migrations");
let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  const file = readdirSync(migrations).find((f) => f.endsWith("-session-handoffs.sql"))!;
  db.exec(readFileSync(join(migrations, file), "utf8"));
  // The HTTP door refuses a card that does not exist.
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY)");
  db.run("INSERT INTO tasks (id) VALUES ('C')");
});

describe("handoff", () => {
  test("MEM-01: six sessions in one repository, only the one running the addressed card receives it", () => {
    createHandoff(db, { fromSession: "s-old", toCard: "card-C", body: "continue from step 3" });
    const sessions = ["s1", "s2", "s3", "s4", "s5"].map((s) => ({ session: s, card: `card-${s}` }));
    sessions.push({ session: "s6", card: "card-C" });
    const got = sessions.map((who) => takeNextHandoff(db, who));
    expect(got.filter(Boolean)).toHaveLength(1);
    expect(got[5]?.body).toBe("continue from step 3");
    expect(got[5]?.deliveredTo).toBe("s6");
    expect(listHandoffs(db)[0]!.deliveredAt).toBeTruthy();
  });

  test("a handoff is consumed once", () => {
    createHandoff(db, { toSession: "s9", body: "x" });
    expect(takeNextHandoff(db, { session: "s9" })?.body).toBe("x");
    expect(takeNextHandoff(db, { session: "s9" })).toBeNull();
  });

  test("a handoff without addressee waits, visible, and nobody gets it", () => {
    createHandoff(db, { body: "orphan" });
    expect(takeNextHandoff(db, { session: "s1", card: "c1" })).toBeNull();
    expect(takeNextHandoff(db, {})).toBeNull();
    const all = listHandoffs(db);
    expect(all).toHaveLength(1);
    expect(all[0]!.deliveredAt).toBeNull();
  });

  test("the HTTP door delivers the same way", async () => {
    const router = createMemoryStoresRouter({ json: (d: unknown, status = 200) => Response.json(d, { status }), db } as never, {
      engineHome: () => "/nonexistent",
      expand: (p) => p,
    });
    const call = async (method: string, path: string, body?: unknown) => {
      const url = new URL(`http://x${path}`);
      const req = new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      const res = await router(req, url, url.pathname, method);
      return (await res!.json()) as Record<string, any>;
    };
    await call("POST", "/api/handoffs", { toCard: "C", body: "hello" });
    expect((await call("GET", "/api/handoffs/next?session=s1&card=other")).handoff).toBeNull();
    expect((await call("GET", "/api/handoffs/next?session=s6&card=C")).handoff.body).toBe("hello");
    expect((await call("GET", "/api/handoffs/next?session=s6&card=C")).handoff).toBeNull();
  });
});
