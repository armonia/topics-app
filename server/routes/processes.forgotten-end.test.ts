/**
 * The list of `GET /api/scripts` keeps only the latest ended runs. The one it
 * drops still answers `GET /api/scripts/:id/end`: the channels service reads it
 * before it calls a command lost (`services/channels/tests/tick.rs`, `end_body`).
 *
 * @covers CMDRUN-02
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const STATE = mkdtempSync(join(tmpdir(), "topics-end-state-"));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = STATE;
const { createProcessesRouter } = await import("./processes");
const { addToRecent } = await import("./processes-output");
const { MAX_RECENT, recentScripts } = await import("./processes-state");

afterAll(() => {
  recentScripts.length = 0;
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  rmSync(STATE, { recursive: true, force: true });
});

const router = createProcessesRouter({
  db: { prepare: () => ({ get: () => null, all: () => [], run: () => {} }), query: () => ({ get: () => null, all: () => [] }) },
  json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
  broadcastToAll: () => {},
} as never);

async function get(path: string) {
  const url = new URL(`http://x${path}`);
  return (await router(new Request(url), url, url.pathname, "GET"))!;
}

const ended = (processId: string) => ({
  processId, scriptName: processId, command: "true", projectPath: "/x", status: "done" as const, pid: 1,
  startedAt: "2026-12-22T10:00:00.000Z", completedAt: "2026-12-22T10:05:00.000Z", exitCode: 0,
  output: [], outputBytes: 0, proc: null,
});

describe("GET /api/scripts/:id/end", () => {
  test("answers for a run the list has dropped", async () => {
    addToRecent(ended("first-run"));
    for (let i = 0; i < MAX_RECENT; i++) addToRecent(ended(`newer-${i}`));
    const list = await (await get("/api/scripts")).json() as { scripts: { processId: string }[] };
    expect(list.scripts.map((s) => s.processId)).not.toContain("first-run");

    const res = await get("/api/scripts/first-run/end");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      processId: "first-run", status: "done", exitCode: 0,
      startedAt: "2026-12-22T10:00:00.000Z", completedAt: "2026-12-22T10:05:00.000Z",
    });
  });

  test("an id it never saw is not found", async () => {
    expect((await get("/api/scripts/never/end")).status).toBe(404);
  });
});
