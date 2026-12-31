/**
 * The per-board switch of the reconciler: off by default, `shadow` to read only,
 * `on` when a person asks.
 * @covers KANBAN-RECON-01
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest, type TestKey } from "../../server/lib/person-signature-test-support";
import { createBoardSettingsRoutes, type BoardSettingsRouteDeps } from "../../server/routes/tasks-board-settings";

const db = new Database(":memory:");
runMigrations(db, join(import.meta.dir, "../.."));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const routes = createBoardSettingsRoutes({
  ctx: { db },
  json,
  readJSON: (req: Request) => req.json(),
  matchRoute: (path: string, pattern: string) => {
    const m = path.match(new RegExp(`^${pattern.replace(":projectId", "([^/]+)")}$`));
    return m ? { projectId: m[1] } : null;
  },
  fail: (e: unknown) => json({ error: String(e) }, 500),
} as unknown as BoardSettingsRouteDeps);

const path = "/api/boards/p/reconciler";
let key: TestKey;
beforeAll(async () => { key = await enrollTestKey(); });
afterAll(() => { clearTestKey(); });

/** The person's signed request from the app; `anonymous` = what a local process or an agent sends. */
async function call(method: "GET" | "PUT", body?: unknown, who: "person" | "anonymous" = "person") {
  const signed = who === "person" ? { key: key.privateKey, headers: INTERFACE_MARK } : {};
  const res = await routes(await personRequest(method, path, { body, ...signed }), path, method);
  return { status: res!.status, body: await res!.json() as { mode?: string; cards?: unknown[]; divergences?: unknown[] } };
}

describe("the reconciler switch of a board", () => {
  it("is switched on by the person only", async () => {
    expect((await call("PUT", { mode: "on" }, "anonymous")).status).toBe(403);
    expect((await call("GET")).body.mode).toBe("off");
  });

  it("is off until somebody turns it to shadow or on", async () => {
    expect((await call("GET")).body).toEqual({ mode: "off", cards: [], divergences: [] });
    expect((await call("PUT", { mode: "yes" })).status).toBe(400);
    expect((await call("PUT", { mode: "on" })).body.mode).toBe("on");
    expect((await call("PUT", { mode: "shadow" })).body.mode).toBe("shadow");
    expect((await call("GET")).body.mode).toBe("shadow");
    expect((await call("PUT", { mode: "off" })).body.mode).toBe("off");
  });
});
