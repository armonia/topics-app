/**
 * The readings the app asks for at every screen: a server without Bun answers
 * them as Bun does, and says "Not Found" for what neither of them serves.
 *
 * @covers RUSTSRV-05
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTarget, type Target } from "./target";

let target: Target;
beforeAll(async () => { target = await startTarget(); }, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

const get = (path: string) => fetch(target.base + path);
const json = async (path: string) => (await get(path)).json() as Promise<any>;
const send = async (method: string, path: string, body: unknown) =>
  (await fetch(target.base + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;

/** Asks until the answer is ready: boot work fills some of these readings. */
async function until(path: string, ready: (body: any) => boolean): Promise<any> {
  const deadline = Date.now() + 25_000;
  for (;;) {
    const body = await json(path);
    if (ready(body) || Date.now() > deadline) return body;
    await Bun.sleep(200);
  }
}

describe("routes", () => {
  for (const path of ["/api/system/status", "/api/system/presence", "/api/system/screen-sessions", "/api/system/screen-data", "/api/usage/quota-rate", "/api/dispatch/memory-queue"]) {
    test(`answers ${path}`, async () => expect((await get(path)).status).toBe(200));
  }
  test("says the switchboard is closed, not that it is missing", async () => {
    expect((await get("/api/switchboard/state")).status).toBe(503);
  });
  test("a path nobody serves is a 404", async () => {
    const res = await get("/api/nothing-here");
    expect([res.status, await res.text()]).toEqual([404, "Not Found"]);
  });
});

describe("fields", () => {
  test("the status says how git and the file tree are read", async () => {
    const status = await json("/api/system/status");
    expect(Object.keys(status.nativeGit).sort()).toEqual(["calls", "enabled", "fallbacks", "lastError", "loaded", "numstatCalls", "numstatFallbacks"]);
    expect(Object.keys(status.nativeFileTree).sort()).toEqual(["calls", "enabled", "fallbacks", "lastError", "loaded"]);
  });
  test("a name the app chose is marked until a person renames the chat", async () => {
    const created = await send("POST", "/api/topics", { name: "New Chat" });
    const read = async () => (await json(`/api/topics/${created.id}`)).topic;
    expect(await read()).toMatchObject({ nameSource: "auto", nameRounds: 0 });
    await send("PATCH", `/api/topics/${created.id}`, { name: "Chosen by a person" });
    await send("PATCH", `/api/topics/${created.id}`, { name: "Proposed later", nameSource: "auto" });
    const after = await read();
    expect(after.name).toBe("Chosen by a person");
    expect(after.nameSource).toBeUndefined();
  });
  test("a scheduled job carries the runs of its day", async () => {
    await send("POST", "/api/scheduled-jobs", { name: "Daily", schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["true"], cwd: target.home } });
    expect((await json("/api/scheduled-jobs")).jobs[0].day).toEqual([]);
  });
  test("the board settings say how the work is paid for", async () => {
    expect(["plan", "metered", "mixed", "unknown"]).toContain((await json("/api/all-boards/settings")).agentPayment);
  });
  test("an engine that declares context windows says so even with none", async () => {
    const claude = (body: any) => body.providers.find((p: any) => p.name === "claude-code");
    const body = await until("/api/providers/snapshot", (b) => claude(b)?.status !== "loading");
    expect(claude(body).modelContextWindows).toEqual({});
  });
  test("the memory reading is dated and counts the cards at work", async () => {
    const body = await until("/api/dispatch/memory-queue", (b) => b.history?.length > 0);
    expect(body.reading.at).toBeString();
    expect(body.history[0].running).toBe(0);
  });
});
