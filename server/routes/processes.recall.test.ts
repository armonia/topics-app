/**
 * The ended runs kept in the list are counted on the whole machine, so other
 * projects push a chat's run out of it before the chat has read how it ended.
 * The agent routes (`read_process_output`, `wait_for_process`) still answer.
 *
 * @covers CMDRUN-08
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

const STATE = mkdtempSync(join(tmpdir(), "topics-recall-state-"));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = STATE;
const { createProcessesRouter } = await import("./processes");
const { addToRecent } = await import("./processes-output");
const { logPathOf } = await import("./processes-persist");
const { recentScripts } = await import("./processes-state");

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
  broadcastDiff: () => {},
  activeStreams: new Map(),
  getTopicBySessionKey: (key: string) => ({ id: key, name: key }),
  resolveTopicCwd: (topic: { id: string }) => (topic.id === "mine" ? "/mine" : "/other"),
} as never);

async function get(path: string) {
  const url = new URL(`http://x${path}`);
  const res = (await router(new Request(url), url, url.pathname, "GET"))!;
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

const ended = (processId: string, projectPath: string, extra: { exitCode?: number; origin?: "person" } = {}) => ({
  processId, scriptName: processId, command: "true", projectPath, status: extra.exitCode ? "error" as const : "done" as const, pid: 1,
  startedAt: "2026-12-29T10:00:00.000Z", completedAt: new Date().toISOString(), exitCode: extra.exitCode ?? 0,
  output: [], outputBytes: 0, proc: null, source: "command" as const,
  cmd: { sessionKey: "mine", topicId: "mine", wake: false, ...(extra.origin ? { origin: extra.origin } : {}) },
});

beforeAll(() => {
  mkdirSync(dirname(logPathOf("build")), { recursive: true });
  writeFileSync(logPathOf("build"), "compiling\nfailed\n");
  addToRecent(ended("build", "/mine", { exitCode: 3 }));
  addToRecent(ended("silent", "/mine"));
  addToRecent(ended("typed", "/mine", { origin: "person" }));
  for (let i = 0; i < 11; i++) addToRecent(ended(`elsewhere-${i}`, "/other"));
});

describe("a run the list has dropped", () => {
  test("read_process_output answers with status, exit code and log", async () => {
    const res = await get("/api/sessions/mine/scripts/build/output");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ done: true, status: "error", exitCode: 3, output: "compiling\nfailed" });
  });

  test("wait_for_process answers the same", async () => {
    const res = await get("/api/sessions/mine/scripts/build/wait?timeout_ms=1000");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reason: "exit", status: "error", exitCode: 3, output: "compiling\nfailed" });
  });

  test("without a log on disk it says that only the outcome is known", async () => {
    const res = await get("/api/sessions/mine/scripts/silent/output");
    expect(res.body).toMatchObject({ status: "done", exitCode: 0, output: "[log no longer on disk: only the outcome is known]" });
  });

  test("stays hidden from another project, and a person's run from everybody", async () => {
    expect((await get("/api/sessions/theirs/scripts/build/output")).status).toBe(404);
    expect((await get("/api/sessions/mine/scripts/typed/output")).status).toBe(404);
  });

  test("the end route does not carry what the recall needs", async () => {
    expect(Object.keys((await get("/api/scripts/build/end")).body)).not.toContain("owner");
  });
});
