/**
 * A workflow: steps in order, one of them waiting for the person (change
 * `one-automations-panel`).
 *
 * @covers AUTO-02
 * @covers AUTO-03
 * @covers AUTO-05
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { jobSubject } from "../../shared/attention";
import { configureAttentionStore, getAttention, resetAttentionStore } from "../attention/store";
import { wireAutomations } from "./automation-wiring";
import { createAgentAction } from "./agent-action";
import { fakeChatDoor } from "./agent-test-support";
import { syncAutomationAttention, type AutomationBell } from "./attention-sync";
import { createCommandAction } from "./command-action";
import { fakeRunner, insertJob, migratedDb, runsOf } from "./command-test-support";
import { createScheduleEngine } from "./engine";
import { createJobsService } from "./jobs-service";
import { createWorkflowAction, normalizeWorkflowAction } from "./workflow";

const command = (word: string) => ({ kind: "command", argv: ["echo", word], cwd: "/work/dir", timeoutSec: 60 });
const STEPS = [
  { title: "Write the notes", action: command("notes") },
  { title: "Publish", ask: true, action: command("publish") },
  { title: "Tell clients", action: command("tell") },
];

let db: Database;
const clock = { now: new Date("2026-12-04T15:00:00.000Z") };
let fake: ReturnType<typeof fakeRunner>;
let rang: string[];

const bell: AutomationBell = {
  waits: (jobId, waitId, words) => rang.push(`waits ${jobId} ${waitId.split(":")[1]} ${words}`),
  clear: (jobId) => rang.push(`clear ${jobId}`),
  failed: (jobId) => rang.push(`failed ${jobId}`),
  recovered: () => {},
};

function build() {
  const door = { closeIfOpen: (...args: Parameters<ReturnType<typeof createScheduleEngine>["closeIfOpen"]>) => engine.closeIfOpen(...args) };
  const commands = createCommandAction(db, door, { runner: fake.runner, projectPath: () => null, now: () => clock.now });
  const workflow = createWorkflowAction(db, { command: commands.executor, now: () => clock.now });
  const engine = createScheduleEngine(db, { executors: { command: commands.executor, workflow: workflow.executor }, now: () => clock.now });
  const jobs = createJobsService(db, { engine, workflow, now: () => clock.now, projectPath: () => null });
  return { engine, jobs, workflow };
}

function end(processIndex: number, exitCode: number, stdout = "") {
  const process = fake.processes.get(fake.started[processIndex]!.processId)!;
  process.exitCode = exitCode;
  process.stdout = stdout;
  process.life = "dead";
}

const argvOf = () => fake.started.map((each) => each.spec.argv[1]);
const sync = () => { rang = []; syncAutomationAttention(db, bell, clock.now); return rang; };

beforeEach(() => {
  db = migratedDb();
  fake = fakeRunner();
  rang = [];
  clock.now = new Date("2026-12-04T15:00:00.000Z");
  insertJob(db, clock, "release", { kind: "workflow", steps: normalizeWorkflowAction({ steps: STEPS }).steps });
});

describe("AUTO-02: the steps of a workflow run one after the other, in one run", () => {
  test("the second step waits for the person, the third starts after it", () => {
    const { engine, jobs } = build();
    engine.tick();
    expect(argvOf()).toEqual(["notes"]);
    end(0, 0, "notes written");
    engine.tick(); // closes step one
    engine.tick(); // reaches step two
    expect(argvOf()).toEqual(["notes"]);
    const view = jobs.get("release");
    expect(view.asks).toMatchObject({ step: 1, title: "Publish" });
    expect(view.lastRun!.steps!.map((step) => step.state)).toEqual(["done", "asking", "todo"]);
    expect(view.lastRun!.steps![0]!.note).toBe("notes written");
    // Waiting for a person holds no slot: a planned restart does not wait for it.
    expect(engine.inFlight()).toBe(0);

    jobs.answerStep("release", view.asks!.runId, "approve", 1);
    expect(argvOf()).toEqual(["notes", "publish"]);
    end(1, 0);
    engine.tick();
    engine.tick();
    expect(argvOf()).toEqual(["notes", "publish", "tell"]);
    end(2, 0);
    engine.tick();
    expect(runsOf(db, "release").map((run) => run.status)).toEqual(["ok"]);
    expect(jobs.get("release").asks).toBeNull();
    expect(fake.log).toEqual([]);
  });

  test("a step that fails ends the round: nothing after it runs", () => {
    const { engine, jobs } = build();
    engine.tick();
    end(0, 1);
    engine.tick();
    engine.tick();
    expect(argvOf()).toEqual(["notes"]);
    expect(runsOf(db, "release")[0]).toMatchObject({ status: "error" });
    expect(jobs.get("release").lastRun!.steps!.map((step) => step.state)).toEqual(["failed", "todo", "todo"]);
  });

  test("a command lost with the machine does not start the workflow again from the top", () => {
    const { engine } = build();
    engine.tick();
    fake.processes.get(fake.started[0]!.processId)!.life = "dead";
    engine.tick();
    expect(runsOf(db, "release").map((run) => run.status)).toEqual(["interrupted"]);
  });
});

describe("AUTO-03: the ok of a step is for the step the person was shown", () => {
  function stopped() {
    const built = build();
    built.engine.tick();
    end(0, 0);
    built.engine.tick();
    built.engine.tick();
    return { ...built, runId: built.jobs.get("release").asks!.runId };
  }

  test("another step number, or a second click, is refused", () => {
    const { jobs, runId } = stopped();
    expect(() => jobs.answerStep("release", runId, "approve", 2)).toThrow(/not waiting/);
    jobs.answerStep("release", runId, "approve", 1);
    expect(() => jobs.answerStep("release", runId, "approve", 1)).toThrow(/not waiting/);
    expect(argvOf()).toEqual(["notes", "publish"]);
  });

  test("«not now» ends the round without running the step", () => {
    const { jobs, engine, runId } = stopped();
    jobs.answerStep("release", runId, "reject", 1);
    engine.tick();
    expect(argvOf()).toEqual(["notes"]);
    expect(runsOf(db, "release")[0]).toMatchObject({ status: "cancelled" });
  });

  test("a workflow made by an agent is born off, even when agent jobs start by themselves", () => {
    const { engine } = build();
    const jobs = createJobsService(db, { engine, now: () => clock.now, projectPath: () => null, agentJobMode: () => "auto" });
    const made = jobs.create({ name: "By an agent", schedule: { kind: "every", minutes: 5 }, action: { kind: "workflow", steps: STEPS } }, { signed: true, author: "agent:abc" });
    expect(made).toMatchObject({ enabled: false, waitsForSwitchOn: true });
  });

  test("a workflow needs steps, each with a title and something to run", () => {
    expect(() => normalizeWorkflowAction({ steps: [] })).toThrow(/at least one step/);
    expect(() => normalizeWorkflowAction({ steps: [{ title: "", action: command("x") }] })).toThrow(/title/);
    expect(() => normalizeWorkflowAction({ steps: [{ title: "x", action: { kind: "card" } }] })).toThrow(/agent or a command/);
  });
});

describe("AUTO-02: two agent steps of one round are two turns", () => {
  test("the second agent step sends its own prompt and reads its own answer", async () => {
    const chat = fakeChatDoor();
    const door = { closeIfOpen: (...args: Parameters<ReturnType<typeof createScheduleEngine>["closeIfOpen"]>) => engine.closeIfOpen(...args) };
    const agent = createAgentAction(db, door, { chat: chat.door, now: () => clock.now });
    const workflow = createWorkflowAction(db, { agent: agent.executor, now: () => clock.now });
    const engine = createScheduleEngine(db, { executors: { agent: agent.executor, workflow: workflow.executor }, now: () => clock.now });
    const steps = normalizeWorkflowAction({ steps: ["Draft", "Send"].map((title) => ({ title, action: { kind: "agent", prompt: `${title} it` } })) }).steps;
    insertJob(db, clock, "letters", { kind: "workflow", steps });
    db.run("UPDATE scheduled_jobs SET enabled = 0 WHERE id = 'release'");

    for (const words of ["drafted", "sent"]) {
      engine.tick();
      await agent.idle();
      const turn = chat.sent.at(-1)!;
      chat.answer(turn.sessionKey, turn.clientMessageId, words);
      engine.tick();
      await agent.idle();
    }
    expect(chat.sent.map((turn) => turn.prompt.split("\n").at(-1))).toEqual(["Draft it", "Send it"]);
    expect(new Set(chat.sent.map((turn) => turn.clientMessageId)).size).toBe(2);
    expect(runsOf(db, "letters").map((run) => run.status)).toEqual(["ok"]);
  });
});

describe("AUTO-05: what waits for the person, or failed, reaches the bell", () => {
  test("a stopped step is a wait of the job; answered, it is cleared", () => {
    const { engine, jobs } = build();
    engine.tick();
    expect(sync()).toEqual(["clear release"]);
    end(0, 0);
    engine.tick();
    engine.tick();
    expect(sync()).toEqual(["waits release 1 release · Publish"]);
    jobs.answerStep("release", jobs.get("release").asks!.runId, "approve", 1);
    expect(sync()).toEqual(["clear release"]);
  });

  test("a failed round rings once", () => {
    const { engine } = build();
    engine.tick();
    end(0, 1);
    engine.tick();
    expect(sync()).toEqual(["clear release", "failed release"]);
    expect(sync()).toEqual(["clear release"]);
  });

  test("a job waiting to be switched on is a wait too", () => {
    db.run("UPDATE scheduled_jobs SET enabled = 0, awaiting_owner = 1 WHERE id = 'release'");
    expect(sync()).toEqual(["waits release undefined release"]);
  });

  test("a one-time job whose date passed waits for nobody: nothing can switch it on any more", () => {
    const at = (iso: string) => db.run("UPDATE scheduled_jobs SET enabled = 0, awaiting_owner = 1, schedule_json = ? WHERE id = 'release'", [JSON.stringify({ kind: "at", at: iso })]);
    at("2026-12-05T09:00:00.000Z");
    expect(sync()).toEqual(["waits release undefined release"]);
    at("2026-12-01T09:00:00.000Z");
    expect(sync()).toEqual(["clear release"]);
    expect(build().jobs.get("release").waitsForSwitchOn).toBe(false);
  });

  test("a failure left behind by a good round leaves the bell", () => {
    resetAttentionStore();
    configureAttentionStore({ db: () => null, recordRow: () => null, sendPush: () => {} });
    const { engine, jobs } = build();
    const automation = wireAutomations(db, { now: () => clock.now });
    engine.tick();
    end(0, 1);
    engine.tick();
    automation.syncBell();
    expect(getAttention(jobSubject("release"))).toMatchObject({ lit: true, outcome: "error" });

    clock.now = new Date(clock.now.getTime() + 60_000);
    jobs.runNow("release");
    end(1, 0);
    engine.tick();
    engine.tick();
    jobs.answerStep("release", jobs.get("release").asks!.runId, "approve", 1);
    end(2, 0);
    engine.tick();
    engine.tick();
    end(3, 0);
    engine.tick();
    expect(runsOf(db, "release").at(-1)!.status).toBe("ok");
    automation.syncBell();
    expect(getAttention(jobSubject("release")).lit).toBe(false);
    resetAttentionStore();
  });

  test("on the real bell: a job switched off takes its failure off, one never switched on is parked, a stopped step is a permission", () => {
    resetAttentionStore();
    configureAttentionStore({ db: () => null, recordRow: () => null, sendPush: () => {} });
    const { engine, jobs } = build();
    const automation = wireAutomations(db, { now: () => clock.now });
    const onBell = (id: string) => { automation.syncBell(); return getAttention(jobSubject(id)); };
    engine.tick();
    end(0, 1);
    engine.tick();
    expect(onBell("release")).toMatchObject({ lit: true, outcome: "error" });
    jobs.update("release", { enabled: false }, { signed: true });
    expect(onBell("release").lit).toBe(false);

    const { id } = jobs.create({ name: "By an agent", schedule: { kind: "every", minutes: 5 }, action: { kind: "workflow", steps: STEPS } }, { signed: true, author: "agent:abc" });
    expect(onBell(id)).toMatchObject({ state: "needs-you", reason: "parked", detail: "By an agent" });

    jobs.update("release", { enabled: true }, { signed: true });
    jobs.runNow("release");
    end(1, 0);
    engine.tick();
    engine.tick();
    expect(onBell("release")).toMatchObject({ state: "needs-you", reason: "permission", detail: "release · Publish" });

    // A one-time job is off because it ran: its failure is still news.
    db.run("UPDATE scheduled_jobs SET enabled = 0, schedule_json = ? WHERE id = 'release'", [JSON.stringify({ kind: "at", at: "2026-12-01T09:00:00.000Z" })]);
    db.run("UPDATE scheduled_job_runs SET status = 'error', bell_at = NULL WHERE job_id = 'release'");
    const kept: string[] = [];
    syncAutomationAttention(db, { ...bell, recovered: (jobId) => kept.push(jobId) }, clock.now);
    expect(kept).not.toContain("release");
    resetAttentionStore();
  });
});

describe("AUTO-02: «run now» does not open a second round of a stopped workflow", () => {
  test("refused while a round is open, and no step runs twice", () => {
    const { engine, jobs } = build();
    engine.tick();
    end(0, 0);
    engine.tick();
    engine.tick();
    expect(() => jobs.runNow("release")).toThrow(/still open/);
    expect(runsOf(db, "release")).toHaveLength(1);
    expect(argvOf()).toEqual(["notes"]);
  });
});
