/**
 * The administrator password of a run, end to end on the server: the real
 * route, the real registry, a real process and the stand-in `sudo` of
 * `tests/fixtures/fake-sudo`. What is pinned hardest: who may answer, and that
 * the password is nowhere afterwards.
 *
 * @covers CHAT-RUN-06
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, realpathSync } from "fs";
import { join } from "path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("command-runs-password");
setupTestDataDir(join(ROOT, "data"));
const PROJECT = realpathSync((mkdirSync(join(ROOT, "project"), { recursive: true }), join(ROOT, "project")));
const SUDO = join(import.meta.dir, "..", "..", "tests", "fixtures", "fake-sudo", "sudo");
const RIGHT = "Fake-Sudo_Right-42";
const WRONG = "Wrong-Guess_17";
// The stand-in cannot be root: the bench says so, as the e2e server does.
const previousE2E = process.env.TOPICS_E2E;
const previousQuotaDir = process.env.TOPICS_JOB_QUOTA_DIR;
process.env.TOPICS_E2E = "1";
process.env.TOPICS_JOB_QUOTA_DIR = join(ROOT, "job-quota");

const { createProcessesRouter } = await import("./processes");
const { logPathOf } = await import("./processes-persist");

let ctx: AppContext;
let processes: ReturnType<typeof createProcessesRouter>;
let role: "owner" | "guest" = "owner";
let peer = "127.0.0.1";
const said: string[] = [];
const consoleMocks: Array<{ mockRestore(): void }> = [];

beforeAll(async () => {
  ctx = await createTestAppContext();
  const keep = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
  for (const level of ["log", "warn", "error", "info", "debug"] as const) consoleMocks.push(spyOn(console, level).mockImplementation(keep));
  Object.assign(ctx, {
    broadcastToAll: (msg: unknown) => { said.push(JSON.stringify(msg)); },
    broadcastToTopicSubscribers: () => {},
    requestIdentity: () => ({ role, deviceId: null, principal: null }),
    requestIp: () => peer,
  });
  processes = createProcessesRouter(ctx);
});
afterAll(async () => {
  for (const m of consoleMocks) m.mockRestore();
  if (previousE2E === undefined) delete process.env.TOPICS_E2E; else process.env.TOPICS_E2E = previousE2E;
  if (previousQuotaDir === undefined) delete process.env.TOPICS_JOB_QUOTA_DIR; else process.env.TOPICS_JOB_QUOTA_DIR = previousQuotaDir;
  await cleanupTestDataDir(ROOT);
});

const PERSON = { "X-Topics-Action-Origin": "interface" };
async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = PERSON): Promise<Response> {
  const u = new URL(url.startsWith("http") ? url : `http://topics.test${url}`);
  const req = new Request(u, { method, headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return (await processes(req, u, u.pathname, method)) as Response;
}

let seq = 0;
type Run = { runId: string; status: string; exitCode: number | null; output: string | null; password?: { id: string; attempt: number; phase: string; command: string } };
async function begin(command: string, headers = PERSON) {
  const name = `pass-${++seq}`;
  const topic = { id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey: `topic:${name}`, color: "#5865f2", icon: "MessageSquare", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), archived: false, provider: "claude-code", projectPath: PROJECT } as unknown as Topic;
  ctx.saveSingleTopic(topic);
  const messageId = ctx.appendLocalMessage(topic.sessionKey, "assistant", "```bash\nsudo id\n```").id;
  const base = `/api/sessions/${encodeURIComponent(topic.sessionKey)}/command-runs`;
  const { runId } = await (await call("POST", base, { messageId, blockKey: 0, command }, headers)).json() as { runId: string };
  const read = async () => ((await (await call("GET", `${base}?messageId=${messageId}`)).json()) as { runs: Run[] }).runs[0]!;
  const until = async (ok: (r: Run) => boolean) => {
    const end = Date.now() + 15_000;
    let run = await read();
    while (!ok(run) && Date.now() < end) { await Bun.sleep(50); run = await read(); }
    expect(ok(run)).toBe(true);
    return run;
  };
  const answer = (body: unknown, h = PERSON, origin = "http://topics.test") => call("POST", `${origin}${base}/${runId}/password`, body, h);
  return { runId, read, until, answer };
}
const asking = (attempt: number) => (r: Run) => r.password?.phase === "asking" && r.password.attempt === attempt;
const over = (r: Run) => r.status !== "running";

/** Every file under `dir`, as text. */
const everything = (dir: string): string => readdirSync(dir, { withFileTypes: true })
  .map((e) => (e.isDirectory() ? everything(join(dir, e.name)) : e.isFile() ? readFileSync(join(dir, e.name), "latin1") : "")).join("\n");

describe("the password of a run", () => {
  test("wrong, asked again; right, exit 0; and it is in no row, log, output, argument or environment", async () => {
    const run = await begin(`${SUDO} sh -c 'env; ps -A -o args=; echo done-as-root'`);
    const first = await run.until(asking(1));
    expect(first.password!.command).toContain("fake-sudo/sudo sh -c");
    expect((await run.answer({ promptId: first.password!.id, password: WRONG })).status).toBe(200);
    const second = await run.until(asking(2));
    expect((await run.answer({ promptId: second.password!.id, password: RIGHT })).status).toBe(200);
    const done = await run.until(over);
    expect(done).toMatchObject({ status: "done", exitCode: 0 });
    expect(done.password).toBeUndefined();
    // The command printed its environment and every argument list on the machine.
    expect(done.output).toContain("SUDO_ASKPASS=");
    expect(done.output).toContain("done-as-root");
    const rows = ctx.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    const database = rows.map((t) => { try { return JSON.stringify(ctx.db.query(`SELECT * FROM "${t.name}"`).all()); } catch { return ""; } }).join("\n");
    for (const secret of [RIGHT, WRONG]) {
      expect(done.output).not.toContain(secret);
      expect(database).not.toContain(secret);
      expect(readFileSync(logPathOf(run.runId), "utf8")).not.toContain(secret);
      expect(everything(join(ROOT, "data"))).not.toContain(secret);
      expect(said.join("\n")).not.toContain(secret);
    }
  }, 40_000);

  test("Cancel ends the run by that name, and what followed does not run", async () => {
    const run = await begin(`echo before; ${SUDO} true; echo AFTER`);
    const first = await run.until(asking(1));
    expect((await run.answer({ promptId: first.password!.id, cancel: true })).status).toBe(200);
    const done = await run.until(over);
    expect(done.status).toBe("cancelled");
    expect(done.output).toContain("before");
    expect(done.output).not.toContain("AFTER");
  }, 30_000);

  test("who may not answer: a guest, an agent, plain http from elsewhere, an unsigned phone", async () => {
    const run = await begin(`${SUDO} true`);
    const { id } = (await run.until(asking(1))).password!;
    const body = { promptId: id, password: RIGHT };
    const code = async (res: Response) => [res.status, ((await res.json()) as { code?: string }).code];
    role = "guest";
    expect(await code(await run.answer(body))).toEqual([403, "guest_forbidden"]);
    role = "owner";
    expect(await code(await run.answer(body, { "x-daemon-token": "anything" } as never))).toEqual([403, "person_only"]);
    expect(await code(await run.answer(body, {} as never))).toEqual([403, "person_only"]);
    peer = "192.0.2.7";
    expect(await code(await run.answer(body))).toEqual([403, "insecure_connection"]);
    // A proxy on this machine lends its loopback address to nobody.
    peer = "127.0.0.1";
    expect(await code(await run.answer(body, { ...PERSON, "x-forwarded-for": "192.0.2.7" } as never))).toEqual([403, "insecure_connection"]);
    peer = "192.0.2.7";
    const previous = process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    try {
      expect(await code(await run.answer(body, PERSON, "https://topics.test"))).toEqual([403, "person_only"]);
    } finally {
      if (previous === undefined) delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE; else process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = previous;
      peer = "127.0.0.1";
    }
    // None of those reached the process; the owner at the computer does.
    expect((await run.read()).password).toMatchObject({ id, phase: "asking" });
    expect((await run.answer(body)).status).toBe(200);
    expect(await run.until(over)).toMatchObject({ status: "done", exitCode: 0 });
    expect(await code(await run.answer(body))).toEqual([409, "prompt_gone"]);
  }, 40_000);

  test("a Run that carries an agent's credential gets no field: its sudo fails on its own", async () => {
    const run = await begin(`${SUDO} true`, { "x-daemon-token": "anything" } as never);
    const done = await run.until(over);
    expect(done.status).toBe("error");
    expect(done.password).toBeUndefined();
  }, 30_000);
});
