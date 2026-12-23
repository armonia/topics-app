/**
 * `run_command` on the registry: any command, in the topic's project, as a
 * process row the panel draws with its log, its status, its Stop and, once it
 * ends, its outcome. Real spawns, short commands.
 *
 * @covers CMDRUN-01, CMDRUN-02
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// The registry keeps its state in the folder DATA_DIR names when it writes:
// this file's own for as long as it runs, handed back to the files after it.
const STATE = mkdtempSync(join(tmpdir(), "topics-cmd-state-"));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = STATE;
const { createProcessesRouter, listOwnedScripts, stopCardCommandProcesses } = await import("./processes");
const { logPathOf } = await import("./processes-persist");
const { flushState } = await import("./processes-persist");
const {
  COMMAND_GROUP_CONFIRM_MS, COMMAND_GROUP_TERM_GRACE_MS, commandProcessGroup, processGroupAlive,
} = await import("../lib/command-process-groups");

const PROJECT = realpathSync(mkdtempSync(join(tmpdir(), "topics-cmd-project-")));
const RUN_COMMAND_RELEASE = join(PROJECT, "run-command.release");
mkdirSync(join(PROJECT, "sub"));
// A link inside the project that points out of it: the third way out.
symlinkSync(tmpdir(), join(PROJECT, "out"));
writeFileSync(join(PROJECT, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
afterAll(() => {
  flushState(); // a pending registry save must land before DATA_DIR moves back
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  rmSync(STATE, { recursive: true, force: true });
  rmSync(PROJECT, { recursive: true, force: true });
});

const TOPIC = { id: "topic-cmd", sessionKey: "topic:cmd" };

function makeRouter(opts: { globalSessionKey?: string; cardId?: string; attemptCardId?: string; cardStatus?: string } = {}) {
  const ctx = {
    db: {
      prepare: (sql: string) => ({
        get: (value: string) => sql.includes("assigned_topic_id") && value === TOPIC.id && opts.cardId
          ? { id: opts.cardId }
          : sql.includes("task_attempts") && value === TOPIC.id && opts.attemptCardId
            ? { id: opts.attemptCardId }
            : sql.includes("SELECT status, archived") && value === opts.cardId
              ? { status: opts.cardStatus ?? "in_progress", archived: 0 }
              : null,
      }),
      query: (sql: string) => ({
        get: (_scope: string, sessionKey: string) =>
          sql.includes("topics.session_key") && sessionKey === opts.globalSessionKey
            ? { scope: "global", topic_id: TOPIC.id, created_at: "x", updated_at: "x" }
            : null,
      }),
    },
    json: (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
    broadcastToAll: () => {},
    getTopicBySessionKey: (k: string) => (k === TOPIC.sessionKey || k === opts.globalSessionKey ? TOPIC : null),
    resolveTopicCwd: () => PROJECT,
  };
  return createProcessesRouter(ctx as never);
}

async function call(router: ReturnType<typeof makeRouter>, method: string, path: string, body?: unknown) {
  const url = new URL(`http://x${path}`);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return (await router(req, url, url.pathname, method))!;
}

const run = (router: ReturnType<typeof makeRouter>, body: unknown, sessionKey = TOPIC.sessionKey) =>
  call(router, "POST", `/api/sessions/${encodeURIComponent(sessionKey)}/commands/run`, body);

type Row = { processId: string; source: string; status: string; exitCode?: number; topicId?: string; stopped?: boolean; closing?: boolean; stopFailed?: boolean; command: string };
async function rowOf(router: ReturnType<typeof makeRouter>, processId: string): Promise<Row | undefined> {
  const { scripts } = await (await call(router, "GET", `/api/sessions/${encodeURIComponent(TOPIC.sessionKey)}/scripts`)).json() as { scripts: Row[] };
  return scripts.find((s) => s.processId === processId);
}
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > end) return v;
    await Bun.sleep(100);
  }
}
async function logOf(router: ReturnType<typeof makeRouter>, processId: string): Promise<string> {
  const body = await (await call(router, "GET", `/api/scripts/${processId}/output`)).json() as { output: string; pending?: string };
  return body.output + (body.pending ?? "");
}

describe("POST /api/sessions/:sessionKey/commands/run", () => {
  test("the command starts and becomes a running row of the topic", async () => {
    const router = makeRouter();
    const command = `while [ ! -f '${RUN_COMMAND_RELEASE}' ]; do sleep 0.05; done; echo tick 1; echo tick 2`;
    const resp = await run(router, { command });
    if (resp.status !== 200) throw new Error(`run_command failed: ${await resp.text()}`);
    expect(resp.status).toBe(200);
    const { processId } = await resp.json() as { processId: string };
    expect(processId).toBeTruthy();

    try {
      const row = await rowOf(router, processId);
      if (row?.status !== "running") throw new Error(`run_command row: ${JSON.stringify(row)}; output: ${await logOf(router, processId)}`);
      expect(row).toMatchObject({ source: "command", topicId: TOPIC.id, status: "running" });
    } finally {
      writeFileSync(RUN_COMMAND_RELEASE, "");
    }

    const done = await until(() => rowOf(router, processId), (r) => r?.status !== "running");
    expect(done).toMatchObject({ status: "done", exitCode: 0 });
    const log = await logOf(router, processId);
    expect(log).toContain("tick 1");
    expect(log).toContain("tick 2");
  });

  test("a fan-out attempt topic registers its owning card", async () => {
    const cardId = "fanout-card";
    const router = makeRouter({ attemptCardId: cardId });
    const { processId } = await (await run(router, { command: "sleep 1" })).json() as { processId: string };
    expect(commandProcessGroup(processId)?.cardId).toBe(cardId);
    await until(() => rowOf(router, processId), (row) => row?.status !== "running");
  });

  test("the outcome stays readable: exit 3 keeps the row, and its log", async () => {
    const router = makeRouter();
    const { processId } = await (await run(router, { command: "echo tick 1; echo tick 2; exit 3" })).json() as { processId: string };
    const row = await until(() => rowOf(router, processId), (r) => r?.status !== "running", 15_000);
    expect(row).toMatchObject({ source: "command", status: "error", exitCode: 3 });
    expect(await logOf(router, processId)).toContain("tick 2");
  });

  test("it runs in the project, or in a directory inside it", async () => {
    const router = makeRouter();
    const a = await (await run(router, { command: "pwd" })).json() as { processId: string };
    const b = await (await run(router, { command: "pwd", cwd: "sub" })).json() as { processId: string };
    await until(() => rowOf(router, b.processId), (r) => r?.status !== "running");
    await until(() => rowOf(router, a.processId), (r) => r?.status !== "running");
    expect((await logOf(router, a.processId)).trim()).toBe(PROJECT);
    expect((await logOf(router, b.processId)).trim()).toBe(join(PROJECT, "sub"));
  });

  test("a cwd outside the project launches nothing", async () => {
    const router = makeRouter();
    const before = (await (await call(router, "GET", "/api/scripts")).json() as { scripts: unknown[] }).scripts.length;
    for (const cwd of ["../..", "/", tmpdir(), "missing-dir", "out"]) {
      const resp = await run(router, { command: "touch escaped", cwd });
      expect(resp.status).toBe(400);
    }
    const after = (await (await call(router, "GET", "/api/scripts")).json() as { scripts: unknown[] }).scripts.length;
    expect(after).toBe(before);
  });

  // The agent's own Bash runs under the CLI's cleaned environment
  // (`providers/claude-code.ts` → `lib/safe-env.ts`). With the server's whole
  // one, `run_command env` printed the server's secrets into the log, the
  // panel and the wake row saved in the chat.
  test("the command sees the environment the agent's Bash sees, without the server's secrets", async () => {
    const saved = { secret: process.env.TOPICS_GOOGLE_CLIENT_SECRET, gemini: process.env.GEMINI_API_KEY };
    process.env.TOPICS_GOOGLE_CLIENT_SECRET = "probe-secret-123";
    process.env.GEMINI_API_KEY = "probe-gemini-456";
    try {
      const router = makeRouter();
      const { processId } = await (await run(router, { command: 'echo "secret=$TOPICS_GOOGLE_CLIENT_SECRET gemini=$GEMINI_API_KEY home=$HOME"' })).json() as { processId: string };
      await until(() => rowOf(router, processId), (r) => r?.status !== "running");
      const log = (await logOf(router, processId)).trim();
      expect(log).toBe(`secret= gemini= home=${process.env.HOME}`);
    } finally {
      if (saved.secret === undefined) delete process.env.TOPICS_GOOGLE_CLIENT_SECRET;
      else process.env.TOPICS_GOOGLE_CLIENT_SECRET = saved.secret;
      if (saved.gemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = saved.gemini;
    }
  });

  test("an empty command is refused", async () => {
    expect((await run(makeRouter(), {})).status).toBe(400);
    expect((await run(makeRouter(), { command: "   " })).status).toBe(400);
  });

  test("the global coordinator has no folder to run it in", async () => {
    const router = makeRouter({ globalSessionKey: "global-session" });
    const resp = await run(router, { command: "echo no" }, "global-session");
    expect(resp.status).toBe(403);
    expect(await resp.json()).toMatchObject({ code: "orchestrator_topic_invariant" });
  });

  test("run_script stays closed to anything undeclared", async () => {
    const resp = await call(makeRouter(), "POST", `/api/sessions/${encodeURIComponent(TOPIC.sessionKey)}/scripts/run`, { scriptName: "echo hi" });
    expect(resp.status).toBe(400);
    expect((await resp.json() as { available: string[] }).available).toEqual(["package.json#dev"]);
  });

  // The worktree guards (the GC's «something alive inside», the eviction before
  // a removal, the ghost reaper) all read this list: a command missing from it
  // let a worktree be slimmed, committed or removed while it ran in there.
  test("a running command is one of Topics' own processes for the worktree guards", async () => {
    const router = makeRouter();
    const { processId, pid } = await (await run(router, { command: "sleep 5" })).json() as { processId: string; pid: number };
    try {
      expect(listOwnedScripts().find((s) => s.processId === processId)).toMatchObject({
        pid, projectPath: PROJECT, source: "command", status: "running",
      });
    } finally {
      await call(router, "POST", `/api/scripts/${processId}/stop`);
      await until(() => rowOf(router, processId), (r) => r?.status !== "running");
    }
    expect(listOwnedScripts().find((s) => s.processId === processId)).toBeUndefined();
  });

  test("Stop ends the command and its children, and the row says stopped", async () => {
    const router = makeRouter();
    const { processId, pid } = await (await run(router, { command: "sleep 30 & sleep 30; wait" })).json() as { processId: string; pid: number };
    await until(() => rowOf(router, processId), (r) => r?.status === "running");
    const stop = await call(router, "POST", `/api/scripts/${processId}/stop`);
    expect(stop.status).toBe(200);

    const row = await until(() => rowOf(router, processId), (r) => r?.status !== "running");
    expect(row).toMatchObject({ source: "command", status: "error", stopped: true });
    // Its own process group: nothing of it is left.
    const group = await until(() => Promise.resolve(processGroupAlive(pid)), (alive) => !alive);
    expect(group).toBe(false);
  });

  // The orphan ignores TERM by design, so it only dies on the SIGKILL that
  // follows the full grace, and the row turns stopped after the KILL is
  // confirmed. Every wait is derived from those two constants, plus a margin
  // wide enough for a loaded machine, so a longer grace cannot outgrow them.
  const LOAD_MARGIN_MS = 20_000;
  const ORPHAN_STOPPED_WITHIN_MS = COMMAND_GROUP_TERM_GRACE_MS + COMMAND_GROUP_CONFIRM_MS + LOAD_MARGIN_MS;

  test("card closure stops a wake:false Apple-shell orphan and marks stopped only after group death", async () => {
    const cardId = "card-process-close";
    const router = makeRouter({ cardId });
    const shell = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
    const orphanShell = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
    const command = `${shell} -c 'trap "" TERM; ${orphanShell} -c "sleep 60; tail -f /dev/null"'`;
    const { processId } = await (await run(router, { command, wake: false })).json() as { processId: string };
    const group = commandProcessGroup(processId)!;
    try {
      expect(group).toMatchObject({ cardId, ownerKey: TOPIC.sessionKey, topicId: TOPIC.id });
      expect((await rowOf(router, processId))?.stopped).toBeUndefined();
      stopCardCommandProcesses(cardId);
      // The closing state lasts the whole grace: that is the window to see it in.
      const retiringRow = await until(() => rowOf(router, processId), (row) => row?.closing === true, COMMAND_GROUP_TERM_GRACE_MS);
      expect(retiringRow).toMatchObject({ status: "running", closing: true });
      expect(retiringRow?.stopped).toBeUndefined();

      const stopped = await until(() => rowOf(router, processId), (row) => row?.stopped === true, ORPHAN_STOPPED_WITHIN_MS);
      expect(stopped).toMatchObject({ status: "error", stopped: true });
      expect(processGroupAlive(group.pgid)).toBe(false);
    } finally {
      if (processGroupAlive(group.pgid)) {
        try { process.kill(-group.pgid, "SIGKILL"); } catch { /* test cleanup: the process group may already be gone */ }
      }
    }
  }, COMMAND_GROUP_TERM_GRACE_MS + ORPHAN_STOPPED_WITHIN_MS + LOAD_MARGIN_MS);
});

// A script's log is written through the registry's folder once per output
// chunk: the door that resolves it creates the folder and probes it each call.
describe("the registry's folder", () => {
  test("is created once per folder the variables name, not at every log write", () => {
    const other = mkdtempSync(join(tmpdir(), "topics-cmd-other-"));
    logPathOf("p-warm");
    const mkdir = spyOn(fs, "mkdirSync");
    try {
      for (let chunk = 0; chunk < 3; chunk++) expect(logPathOf(`p-${chunk}`).startsWith(STATE)).toBe(true);
      expect(mkdir).toHaveBeenCalledTimes(0);
      // Another folder named: resolved and created again, once.
      process.env.DATA_DIR = other;
      expect(logPathOf("p-other").startsWith(other)).toBe(true);
      const created = mkdir.mock.calls.length;
      expect(created).toBeGreaterThan(0);
      logPathOf("p-other-2");
      expect(mkdir.mock.calls.length).toBe(created);
    } finally {
      mkdir.mockRestore();
      process.env.DATA_DIR = STATE;
      rmSync(other, { recursive: true, force: true });
    }
  });
});
