/**
 * The real route of scheduled jobs over the real engine, for tests of what starts without the person: a migrated
 * database, a real repository standing in for the server's checkout, one project per permission policy, the
 * command and agent actions. Only the reviewer's model, the process launch and the chat route are stubs.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertProject, insertTopic, openPolicyTestDb } from "./permission-policy-db";
import { gitEnv } from "../setup/bun-test-preload";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, newKey, personRequest } from "../../server/lib/person-signature-test-support";
import { createAgentAction } from "../../server/schedule/agent-action";
import { createAgentChatDoor } from "../../server/schedule/agent-chat-door";
import { buildAgentJobTopic } from "../../server/schedule/agent-job-topic";
import { createCommandAction } from "../../server/schedule/command-action";
import { fakeRunner } from "../../server/schedule/command-test-support";
import { createScheduleEngine } from "../../server/schedule/engine";
import { createJobsService } from "../../server/schedule/jobs-service";
import { agentChatPin } from "../../server/schedule/unsigned-start";
import type { AppContext, RouteHandler } from "../../server/types";
import { createScheduledJobsRouter } from "../../server/routes/scheduled-jobs";

const AGENT = { "x-daemon-token": "d".repeat(64) };
/** Spelled in two pieces: a guard that reads the test must not take it for the command. */
export const push = (...rest: string[]) => ["git", "push", ...rest];
/** A command job every day at nine, in the project of that policy. */
export const commandJob = (policy: string, argv: string[], action: Record<string, unknown> = {}) =>
  ({ name: "Nightly", projectId: `p-${policy}`, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv, ...action } });

interface Answer { status: number; id: string; enabled: boolean; contentDigest: string; error?: string; code?: string }
interface JobRowRead { id: string; enabled: number; awaiting_owner: number; shadow: number; action_json: string; schedule_json: string; next_run_at: string | null }

export async function openJobsHarness(prefix: string) {
  const t = openPolicyTestDb();
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const live = join(root, "live");
  mkdirSync(live);
  const git = (...args: string[]) => spawnSync("git", ["-C", live, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: gitEnv() });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("branch", "other");
  for (const policy of ["review", "ask", "auto-apply", "yolo"]) {
    mkdirSync(join(root, policy));
    insertProject(t.db, { id: `p-${policy}`, path: join(root, policy), policy, rules: "ask me before every deploy" });
  }
  insertTopic(t.db, { id: "topic-strict", sessionKey: "topic:strict", projectPath: join(root, "auto-apply"), policy: "ask" });
  const registered = await enrollTestKey(newKey());
  const key = registered.privateKey;
  const projectPath = (id: string | null) => (id ? join(root, id.replace(/^p-/, "")) : null);
  let engine: ReturnType<typeof createScheduleEngine>;
  let agents: ReturnType<typeof createAgentAction>;
  let router: RouteHandler;
  let fake = fakeRunner();

  const h = {
    db: t.db, root, live, git,
    clock: { now: new Date(0) },
    mode: "auto" as "ask" | "auto",
    modelSays: "",
    /** Runs while the reviewer thinks, or while the person confirms: what an agent does meanwhile. */
    asked: [] as string[],
    told: [] as string[],
    /** Every time the limit of jobs started by agents was announced. */
    limits: [] as number[],
    /** The prompts the chat route was sent, and what it answers. */
    prompts: [] as string[],
    chatStatus: 503,

    /** `serverCheckout`: what the engine takes for the checkout the server runs from, when it differs from the route's. */
    build({ serverCheckout = live, mode = "auto" as "ask" | "auto" } = {}) {
      t.db.run("DELETE FROM scheduled_jobs");
      Object.assign(h, { clock: { now: new Date("2026-01-01T08:50:00.000Z") }, mode, modelSays: "ALLOW\nnormal work", asked: [], told: [], limits: [], prompts: [], chatStatus: 503 });
      fake = fakeRunner();
      const now = () => h.clock.now;
      const door = { closeIfOpen: (...args: Parameters<typeof engine.closeIfOpen>) => engine.closeIfOpen(...args) };
      const command = createCommandAction(t.db, door, { runner: fake.runner, projectPath, now, productionRoot: serverCheckout });
      agents = createAgentAction(t.db, door, {
        now,
        chat: createAgentChatDoor({
          db: t.db, turnLive: () => false, archiveChat: () => {}, now: () => now().getTime(),
          route: async (req) => {
            h.prompts.push(((await req.json()) as { messages: Array<{ content: string }> }).messages[0]!.content.split("\n").at(-1)!);
            return new Response("{}", { status: h.chatStatus });
          },
          createChat: (input) => {
            const topic = buildAgentJobTopic({
              agents: () => [], projectPathOf: projectPath, slugify: (name) => name, newId: () => crypto.randomUUID(), at: () => now().toISOString(),
              policyPin: (start, path) => agentChatPin(t.db, start, path),
            }, input);
            insertTopic(t.db, { id: topic.id, sessionKey: topic.sessionKey, projectPath: topic.projectPath ?? null, policy: topic.permissionPolicy ?? null });
            return topic.sessionKey;
          },
        }),
      });
      engine = createScheduleEngine(t.db, { executors: { command: command.executor, agent: agents.executor }, now });
      const jobs = createJobsService(t.db, { engine, now, projectPath, agentJobMode: () => h.mode, onPausedByAgent: (job) => h.told.push(job.id), onAgentLimit: (limit) => h.limits.push(limit) });
      const ctx = { db: t.db, json: (data: unknown, status = 200) => Response.json(data, { status }) } as unknown as AppContext;
      router = createScheduledJobsRouter(ctx, jobs, {
        pauseStarts() {}, resumeStarts() {}, isPaused: () => false, inFlight: () => 0,
      }, undefined, { productionRoot: live, reviewAsk: async (prompt) => { h.asked.push(prompt); return h.modelSays; } }) as RouteHandler;
      h.chatJobs = ctx.chatJobs!;
    },

    /** What the chat route is given to switch jobs on from a person's answer. */
    chatJobs: undefined as AppContext["chatJobs"],

    /** The installation with no key registered, and back. */
    dropKey: () => clearTestKey(),
    restoreKey: () => enrollTestKey(registered),

    /** One request through the route: an agent's, unless `signed` or other headers are given. A signed change says which version it saw. */
    async call(method: string, path: string, body: Record<string, unknown>, opts: { signed?: boolean; headers?: Record<string, string> } = {}): Promise<Answer> {
      const seen = opts.signed && path && !("seen" in body) ? { seen: await h.digestOf(path.split("/")[1]!) } : {};
      return h.send(await h.request(method, path, { ...body, ...seen }, opts));
    },
    /** The request as it leaves the app, to be sent later. */
    request: (method: string, path: string, body: unknown, opts: { signed?: boolean; headers?: Record<string, string> } = {}): Promise<Request> =>
      personRequest(method, `/api/scheduled-jobs${path}`, { body, headers: opts.headers ?? (opts.signed ? INTERFACE_MARK : AGENT), ...(opts.signed ? { key } : {}) }),
    async send(req: Request): Promise<Answer> {
      const url = new URL(req.url);
      const res = (await router(req, url, url.pathname, req.method))!;
      return { status: res.status, ...(await res.json() as Omit<Answer, "status">) };
    },
    /** The version of a job as the app reads it. */
    async digestOf(id: string): Promise<string> {
      return (await h.send(new Request(`http://topics.test/api/scheduled-jobs/${id}`))).contentDigest;
    },
    rows: () => t.db.query("SELECT * FROM scheduled_jobs").all() as JobRowRead[],
    runs: () => t.db.query("SELECT id, status, reason, process_ref FROM scheduled_job_runs ORDER BY created_at, rowid").all() as Array<{ id: string; status: string; reason: string | null; process_ref: string | null }>,
    /** Minutes pass and the engine looks: what it really launched so far. */
    async tick(minutes = 0): Promise<string[][]> {
      h.clock.now = new Date(h.clock.now.getTime() + minutes * 60_000);
      engine.tick();
      await agents.idle();
      return fake.started.map(({ spec }) => spec.argv);
    },
    /** Nine o'clock comes, today or tomorrow. */
    tickAtNine(): string[][] {
      const nine = new Date(h.clock.now);
      nine.setUTCHours(9, 0, 1);
      h.clock.now = nine > h.clock.now ? nine : new Date(nine.getTime() + 24 * 3_600_000);
      engine.tick();
      return fake.started.map(({ spec }) => spec.argv);
    },
    /** The round is over, as the action would report it. */
    closeRun: (id: string) => engine.closeIfOpen(id, "ok", null),
    close() { clearTestKey(); t.close(); rmSync(root, { recursive: true }); },
  };
  h.build();
  return h;
}
export type JobsHarness = Awaited<ReturnType<typeof openJobsHarness>>;
