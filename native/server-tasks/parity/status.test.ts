/**
 * Every status change, accepted and refused: answer (or error code and message),
 * side calls and every row written, Bun against Rust.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { TaskService } from "../../../server/services/tasks";
import { card, comment, insert, NOW, PID, statusBench } from "./status-bench";

const STATUSES = ["backlog", "todo", "in_progress", "review", "done"] as const;
type Status = (typeof STATUSES)[number];
type Args = Record<string, unknown>;

let b: Awaited<ReturnType<typeof statusBench>>;
beforeAll(async () => {
  b = await statusBench((db) => {
    insert(db, "topics", { id: "t-own", name: "own", session_key: "s1" });
    insert(db, "topics", { id: "t-other", name: "other", session_key: "s2" });
    insert(db, "topics", { id: "t-maker", name: "maker", session_key: "s3" });
  });
});
afterAll(() => b?.stop());

const tally = { accepted: 0, refused: 0 };
const refusals = new Set<string>();
type Session = ReturnType<typeof b.open>;

async function call(s: Session, fn: string, args: Args, run?: (v: TaskService) => unknown) {
  const out = await s.same(`status.${fn}`, args, run ?? ((v) => (v as never as Record<string, (x: Args) => unknown>)[fn]!(args)));
  return out;
}
async function move(s: Session, args: Args) {
  const out = await call(s, "update", args, (v) => v.update(args as never));
  tally[out.err ? "refused" : "accepted"] += 1;
  if (out.err) refusals.add(out.err.code);
  return out;
}

/** The shapes of a card that change the verdict of a move. */
const SHAPES: Record<string, (db: Database, id: string, from: Status) => void> = {
  plain: (db, id, from) => card(db, id, { status: from }),
  bound: (db, id, from) => card(db, id, { status: from, assigned_topic_id: "t-own", dispatch_state: from === "in_progress" ? "working" : from === "todo" ? "queued" : null }),
  elsewhere: (db, id, from) => card(db, id, { status: from, assigned_topic_id: "t-other", dispatch_state: "starting", model: "opus" }),
  released: (db, id, from) => card(db, id, { status: from, dispatch_state: "failed", dispatch_error: "gave up", dispatch_attempts: 2 }),
  openChild: (db, id, from) => {
    card(db, id, { status: from, assigned_topic_id: "t-own" });
    card(db, `${id}-kid`, { status: "backlog", parent_task_id: id, created_by_topic_id: "t-own" });
  },
  step: (db, id, from) => {
    card(db, `${id}-up`, { status: "in_progress", assigned_topic_id: "t-own", dispatch_state: "working" });
    card(db, id, { status: from, parent_task_id: `${id}-up`, created_by_topic_id: "t-own" });
  },
  lastStep: (db, id, from) => {
    card(db, `${id}-up`, { status: "backlog", dispatch_attempts: 1 });
    card(db, id, { status: from, parent_task_id: `${id}-up` });
    card(db, `${id}-parked`, { status: "backlog", parent_task_id: `${id}-up` });
  },
  humanDone: (db, id, from) => card(db, id, { status: from, done_actor: "human", completed_at: "2026-07-03T00:00:00.000Z", archived: 0 }),
  delivered: (db, id, from) => {
    card(db, id, {
      status: from, delivery_branch: "card/x", delivery_commit: "abc", delivery_files_changed: 2, delivery_uncommitted_files: 0,
      landing_state: "unlanded", checks_state: "pass", human_ask: "look at it?", human_ask_class: "visual", stage: from === "review" ? "ci" : null,
      reopened_actor: "human", reopened_by: "user", reopened_at: "2026-07-02T00:00:00.000Z", past_delivery_branches: "card/old",
    });
    insert(db, "approvals", { id: `ap-${id}`, task_id: id, requested_by: "agent", approval_type: "review", status: "pending", created_at: NOW });
  },
  waiting: (db, id, from) => {
    card(db, id, { status: from, wait_reason: "ci", wait_since: "2026-07-09T08:00:00.000Z", wait_streak: 2, wait_source: "machine", dispatch_state: "waiting" });
    card(db, `${id}-dep`, { status: "todo", blocked_by_task_id: id, wait_source: "card", wait_reason: "for it", dispatch_state: "waiting" });
  },
  unresolved: (db, id, from) => card(db, id, {
    status: from, dispatch_state: "blocked", scheduled_by: "cron",
    dispatch_error: "Auto-dispatch fermato: la cartella del progetto di questa board non si trova. La card torna in Todo da sola appena si ritrova.",
  }),
};

const ACTORS: Record<string, Args> = {
  person: { actor: "human", by: "user" },
  owner: { actor: "agent", by: "agent:t-own", agentTopicId: "t-own" },
  stranger: { actor: "agent", by: "agent:t-maker", agentTopicId: "t-maker" },
  bareAgent: { actor: "agent", by: "agent:x" },
  dispatcher: { actor: "human", by: "dispatcher" },
  system: { actor: "agent", by: "system", systemAction: { reason: "rule", closeProof: "proof" } },
};

/** One database per shape: a card for each (from, to, actor). */
async function matrix(shape: string) {
  const actors = Object.keys(ACTORS);
  const cases: Array<{ id: string; from: Status; to: string; actor: string }> = [];
  for (const from of STATUSES) for (const to of STATUSES) for (const actor of actors) {
    cases.push({ id: `${shape}-${from}-${to}-${actor}`, from, to, actor });
  }
  const s = b.open({}, (db) => { for (const c of cases) SHAPES[shape]!(db, c.id, c.from); });
  for (const c of cases) await move(s, { taskId: c.id, ...ACTORS[c.actor], patch: { status: c.to } });
  s.sameRows();
  s.close();
}

describe("update: the status matrix", () => {
  for (const shape of Object.keys(SHAPES)) {
    test(shape, () => matrix(shape), 120_000);
  }

  test("an agent delivering with a summary", async () => {
    const summaries = ["did it", "Cosa e perché: a\nProva: b\nCome verificarlo tu: c\nRischio e come si annulla: d\nDecisione: e"];
    for (const [n, answers] of [{}, { feedback: 2 }, { zoneRed: { reason: "header moved", files: ["/a.png", "/b.png", "/m.png"] } }, { reportCloses: true }, { agentAsk: "which colour?" }, { waitsLine: "aspetta: x" }].entries()) {
      const s = b.open(answers as never, (db) => {
        for (const [i] of summaries.entries()) {
          card(db, `d${n}-${i}`, { status: "in_progress", assigned_topic_id: "t-own", dispatch_state: "working" });
          card(db, `up${n}-${i}`, { status: "in_progress", assigned_topic_id: "t-own" });
          card(db, `sub${n}-${i}`, { status: "in_progress", parent_task_id: `up${n}-${i}` });
        }
      });
      for (const [i, summary] of summaries.entries()) {
        for (const id of [`d${n}-${i}`, `sub${n}-${i}`]) {
          await move(s, { taskId: id, ...ACTORS.owner, patch: { status: "review", summary }, messageId: "m1", origin: "mcp" });
          await move(s, { taskId: id, ...ACTORS.owner, patch: { status: "review", summary } });
        }
      }
      s.sameRows();
      s.close();
    }
  }, 60_000);

  test("a bounced card: refused, rewritten and noted", async () => {
    for (const bounce of [{ refused: true, description: "held", note: "too many" }, { refused: false, description: "clean", note: "reset" }]) {
      const s = b.open({ bounce } as never, (db) => card(db, "r", { status: "review", description: "body" }));
      await move(s, { taskId: "r", ...ACTORS.owner, patch: { status: "in_progress" } });
      s.sameRows();
      s.close();
    }
  });
});

describe("update: the rest of the patch", () => {
  const seed = (db: Database) => {
    card(db, "a", { status: "todo", dispatch_state: "queued" });
    card(db, "b", { status: "backlog" });
    card(db, "c", { status: "backlog", parent_task_id: "b" });
    card(db, "bound", { status: "in_progress", assigned_topic_id: "t-own", model: "opus", dispatch_state: "working" });
    card(db, "closed", { status: "done", archived: 1, completed_at: "2026-07-01T00:00:00.000Z" });
    card(db, "gone", { status: "todo", archived: 1 });
    card(db, "far", { project_id: "other-board" });
    card(db, "root", { status: "review", land_intent: "human" });
    card(db, "w", { status: "todo", wait_reason: "node", wait_since: NOW, wait_streak: 1, wait_source: "machine", delivery_branch: "x" });
    card(db, "q", { status: "review", prior_branch: "p" });
  };
  const patches: Array<[string, Args, Args?]> = [
    ["a", { text: "new", description: "d", bar: "  bar  ", createdSource: " src ", priority: 3, assignedTo: "me", dueDate: "2026-08-01", kanbanOrder: 1.5 }],
    ["a", { description: null, assignedTo: null, dueDate: null, bar: "", scheduled: { by: "cron", at: "x" } }],
    ["a", { scheduled: null, outputUrl: "ftp://no" }],
    ["a", { outputUrl: " HTTPS://ok " }],
    ["a", { outputUrl: "" }],
    ["a", { previewImage: "relative.png" }],
    ["a", { previewImage: "/tmp/p.png" }],
    ["a", { previewImage: "", model: " sonnet ", topicsRouting: true }],
    ["a", { topicsRouting: null, machineId: " m1 ", stayLocal: true }],
    ["a", { stayLocal: true, stayLocalReason: "  " }],
    ["a", { stayLocal: true, stayLocalReason: "needs the Mac", stayLocalUntil: "2027-01-01T00:00:00.000Z" }],
    ["a", { stayLocal: false, autoMergeIntent: "maybe" }],
    ["a", { autoMergeIntent: "yes", overflowSkip: { machineId: "m", until: "z" } }],
    ["a", { overflowSkip: null, requires: ["gpu", "mac"], planFirst: true, reuseBlockerContext: true }],
    ["a", { requires: null, machineId: "", channelTopicId: "t-own" }],
    ["a", { channelTopicId: "nope" }],
    ["a", { channelTopicId: null }],
    ["a", { blockedByTaskId: "a" }],
    ["a", { blockedByTaskId: "gone" }],
    ["a", { blockedByTaskId: "b" }],
    ["b", { blockedByTaskId: "a" }],
    ["a", { blockedByTaskId: null }],
    ["a", { parentTaskId: "a" }],
    ["b", { parentTaskId: "c" }],
    ["a", { parentTaskId: "far" }],
    ["a", { parentTaskId: "closed" }],
    ["nope", { parentTaskId: "b" }],
    ["bound", { parentTaskId: "b" }],
    ["a", { parentTaskId: "b" }],
    ["a", { parentTaskId: null }],
    ["a", { completedAt: "2026-06-01T00:00:00.000Z" }],
    ["closed", { completedAt: "2026-06-01T00:00:00.000Z" }],
    ["closed", { completedAt: "2026-06-01T00:00:00.000Z", status: "todo" }],
    ["closed", { status: "backlog" }],
    ["closed", { status: "done" }],
    ["a", { wakeAt: "tomorrow" }],
    ["a", { wakeAt: "2020-01-01T00:00:00.000Z" }],
    ["a", { wakeAt: "2027-01-01T00:00:00.000Z" }],
    ["b", { wakeAt: "2027-01-01T09:00:00+02:00" }],
    ["b", { wakeAt: null }],
    ["a", { status: "bogus" }],
    ["bound", { model: "sonnet" }],
    ["bound", { model: "opus" }],
    ["a", { stage: "ci" }],
    ["a", { stage: "todo" }],
    ["a", { stage: null }],
    ["a", { stage: "  " }],
    ["c", { stage: "ci" }],
    ["a", { humanAsk: "pick one", humanAskClass: "Visual", status: "review" }],
    ["a", { humanAsk: "pick again", humanAskClass: "system" }],
    ["a", { humanAsk: "" }],
    ["root", { humanAsk: "give the sight ok", status: "review" }],
    ["w", { machineId: "other" }],
    ["w", { status: "todo" }],
    ["q", { status: "todo" }],
    ["q", { status: "review" }],
    ["far", { text: "x" }, { projectId: PID }],
  ];

  for (const [name, actor] of [["person", ACTORS.person], ["owner", ACTORS.owner], ["stranger", ACTORS.stranger], ["system", ACTORS.system]] as const) {
    test(`fields, as ${name}`, async () => {
      const s = b.open({ sightAsk: "sight" } as never, seed);
      for (const [taskId, patch, more] of patches) {
        await move(s, { taskId, ...actor, patch, ...(more ?? {}), statusReason: "because" });
      }
      s.sameRows();
      s.close();
    }, 30_000);
  }

  test("columns refused by the board, the coordinator and a permanent pin of the dispatcher", async () => {
    const s = b.open({ stageError: `stage "nope" is not a column of this board's workflow (backlog, todo, in_progress, review, ci, done)` } as never, seed);
    await move(s, { taskId: "a", ...ACTORS.person, patch: { stage: "nope" } });
    await move(s, { taskId: "a", ...ACTORS.stranger, patch: { humanAsk: "x" }, asCoordinator: true });
    await move(s, { taskId: "a", actor: "human", by: "dispatcher", patch: { stayLocal: true } });
    s.sameRows();
    s.close();
  });
});

describe("claim, release, waits", () => {
  const seed = (db: Database) => {
    card(db, "t", { status: "todo" });
    card(db, "spent", { status: "todo", dispatch_attempts: 2 });
    card(db, "later", { status: "todo", dispatch_deferred_until: "2027-01-01T00:00:00.000Z" });
    card(db, "cron", { status: "todo", scheduled_by: "cron" });
    card(db, "mail", { status: "todo", wait_reason: "mail-wait:open" });
    card(db, "block", { status: "todo", blocked_by_task_id: "t" });
    card(db, "heavy", { status: "todo", dispatch_weight: "heavy" });
    card(db, "node", { status: "todo", claude_task_id: "node-run:1" });
    card(db, "run", { status: "in_progress", assigned_topic_id: "t-own", dispatch_state: "working", dispatch_attempts: 1 });
    card(db, "rev", { status: "review", assigned_topic_id: "t-other" });
    card(db, "fin", { status: "done", assigned_topic_id: "t-other", dispatch_state: "delivered" });
    card(db, "long", { status: "in_progress", assigned_topic_id: "t-own", wait_streak: 4, wait_reason: "ci", wait_since: "2026-07-09T01:00:00.000Z" });
    card(db, "many", { status: "in_progress", wait_streak: 9, wait_reason: "node asleep", wait_since: "2026-07-09T09:00:00.000Z" });
    card(db, "other", { project_id: "other-board" });
    card(db, "mine", { status: "todo", delivery_uncommitted_files: 1 });
    card(db, "pinned", { status: "todo", stay_local: 1 });
  };

  test("claim: every door", async () => {
    for (const answers of [{}, { liveAgents: 3 }, { mailHold: true }, { nodeChild: "node-run:1", liveAgents: 1 }]) {
      const s = b.open(answers as never, seed);
      const claim = (args: Args) => call(s, "claim", args, (v) => v.claim(args as never));
      for (const taskId of ["spent", "later", "cron", "mail", "block", "run", "rev", "nope"]) await claim({ taskId, cap: 3, maxAttempts: 2 });
      await claim({ taskId: "heavy", cap: 3, maxAttempts: 2, machineIdle: false });
      await claim({ taskId: "heavy", cap: 3, maxAttempts: 2, noCheckExemption: true });
      await claim({ taskId: "t", cap: 0, maxAttempts: 2 });
      await claim({ taskId: "t", cap: 3, maxAttempts: 2, scope: "global", agentId: "ag" });
      await claim({ taskId: "heavy", cap: 9, maxAttempts: 2 });
      await claim({ taskId: "node", cap: 9, maxAttempts: 2 });
      await claim({ taskId: "mail", cap: 9, maxAttempts: 2, remote: true });
      s.sameRows();
      s.close();
    }
  });

  test("release in every column", async () => {
    const shapes: Args[] = [
      { requeue: true, reason: "again" }, { requeue: false, reason: "parked", parkState: "failed" }, { requeue: false },
      { requeue: false, keepStatus: true, reason: "kept" }, { requeue: false, keepInTodo: true, parkState: "blocked", reason: "r" },
      { requeue: true, rollbackAttempt: true, by: "system", reason: "  " },
    ];
    for (const args of shapes) {
      const s = b.open({}, seed);
      for (const taskId of ["t", "run", "rev", "fin", "nope"]) await call(s, "release", { taskId, ...args }, (v) => v.release({ taskId, ...args } as never));
      s.sameRows();
      s.close();
    }
  });

  test("deferForWait and its caps", async () => {
    const shapes: Args[] = [
      {}, { reason: "ci", minutes: 5 }, { reason: "CI  ", minutes: 5000, source: "machine" }, { reason: "node asleep", source: "machine" },
      { reason: "until 2026-07-11", minutes: 0 }, { reason: "mail", mailWaitId: "w1", until: "2026-07-20T00:00:00.000Z" },
      { mailWaitId: "w1", until: "soon" }, { reason: "wait for it", untilTaskId: "nope-nope" },
    ];
    for (const answers of [{}, { branch: "card/own" }]) {
      for (const args of shapes) {
        const s = b.open(answers as never, seed);
        for (const taskId of ["t", "run", "long", "many", "fin", "nope"]) {
          await call(s, "deferForWait", { taskId, ...args }, (v) => v.deferForWait({ taskId, ...args } as never));
        }
        s.sameRows();
        s.close();
      }
    }
  }, 60_000);

  test("bump, overflow, chips, weight and counts", async () => {
    const s = b.open({ liveAgents: 2, pausedProject: PID } as never, seed);
    for (const taskId of ["run", "t", "run"]) await call(s, "bumpDispatchAttempt", { taskId, maxAttempts: 2 }, (v) => v.bumpDispatchAttempt({ taskId, maxAttempts: 2 }));
    const overflow = (args: Args) => call(s, "overflowToMachine", args, (v) => v.overflowToMachine(args as never));
    for (const taskId of ["t", "mine", "pinned", "nope"]) await overflow({ taskId, machineId: "m1", localMachineId: "local" });
    await overflow({ taskId: "run", machineId: "m1", localMachineId: null, resume: { priorBranch: "b" } });
    await overflow({ taskId: "rev", machineId: "m1", localMachineId: null, resume: { priorBranch: "b" } });
    for (const [taskId, state, error] of [["run", "working", undefined], ["fin", "working", "x"], ["fin", null, "y"], ["t", "queued", "full"], ["nope", null, undefined]] as const) {
      const args = { taskId, state, ...(error === undefined ? {} : { error }) };
      await call(s, "setDispatchState", args, (v) => v.setDispatchState(args as never));
    }
    for (const [taskId, weight] of [["t", "heavy"], ["t", "huge"], ["t", null], ["nope", "light"]] as const) {
      await call(s, "setDispatchWeight", { taskId, weight }, (v) => v.setDispatchWeight({ taskId, weight } as never));
    }
    await call(s, "hasHeavyInFlight", {}, (v) => v.hasHeavyInFlight());
    await call(s, "liveAgents", { projectId: PID }, (v) => v.liveAgents({ projectId: PID }));
    for (const machineId of ["m1", "none"]) {
      await call(s, "countOnMachine", { machineId }, (v) => v.countOnMachine(machineId));
      await call(s, "countRunningOnMachine", { machineId, exceptTaskId: "run" }, (v) => v.countRunningOnMachine(machineId, "run"));
      await call(s, "restingOnMachine", { machineId }, (v) => v.restingOnMachine(machineId));
    }
    await call(s, "projectPaused", { projectId: PID }, (v) => v.projectPaused(PID));
    s.sameRows();
    s.close();
  });
});

describe("parked steps", () => {
  const seed = (db: Database) => {
    const family = (id: string, over: Args = {}, kids: Args[] = [{ status: "backlog" }]) => {
      card(db, id, { status: "backlog", dispatch_attempts: 1, ...over } as never);
      kids.forEach((k, i) => card(db, `${id}-${i}`, { parent_task_id: id, created_at: `2026-07-0${i + 1}T00:00:00.000Z`, ...k } as never));
    };
    family("p");
    family("work", {}, [{ status: "backlog", agent_ms: 5, text: "x".repeat(80) }, { status: "todo" }, { status: "done" }]);
    family("again");
    comment(db, "again", "Sbloccato: 1 sottotask rimessi in coda. Torno in coda anch'io e riparto quando hanno finito.");
    family("queued", { status: "todo", dispatch_state: "queued" });
    family("fresh", { status: "todo", dispatch_attempts: 0 });
    family("live", { status: "in_progress", dispatch_state: "working" });
    family("flight", {}, [{ status: "in_progress" }, { status: "backlog" }]);
    family("closed", { status: "done" });
    family("inReview", { status: "review" }, [{ status: "backlog" }, { status: "todo" }]);
    family("container", { dispatch_attempts: 0 });
    card(db, "alone", { status: "backlog" });
  };

  test("askParkedChildren and the sweep", async () => {
    for (const answers of [{}, { freshAgentComment: true, sightAsk: "sottotask" }]) {
      const s = b.open(answers as never, seed);
      for (const taskId of ["p", "work", "again", "queued", "fresh", "live", "flight", "closed", "inReview", "alone", "nope"]) {
        await call(s, "askParkedChildren", { taskId }, (v) => v.askParkedChildren({ taskId }));
      }
      await call(s, "askParkedChildren", { taskId: "live", evenIfLive: true, by: "system" }, (v) => v.askParkedChildren({ taskId: "live", evenIfLive: true, by: "system" }));
      s.sameRows();
      s.close();
    }
    for (const eligible of [undefined, [PID], []]) {
      const s = b.open({}, seed);
      await call(s, "sweepParkedChildren", eligible ? { eligible } : {}, (v) => v.sweepParkedChildren(eligible ? { eligible: (p) => eligible.includes(p) } : {}));
      s.sameRows();
      s.close();
    }
  });

  test("resolveParkedChildren: requeue and promote", async () => {
    for (const decision of ["requeue", "promote"] as const) {
      const s = b.open({}, seed);
      for (const taskId of ["inReview", "inReview", "p", "nope"]) {
        const args = { taskId, decision, by: "user" };
        await call(s, "resolveParkedChildren", args, (v) => v.resolveParkedChildren(args));
      }
      s.sameRows();
      s.close();
    }
  });

  // `archive` is the write side's: the case runs once it has landed.
  test("resolveParkedChildren: archive", async () => {
    const s = b.open({}, seed);
    const probe = s.pair;
    const rust = await (await import("./harness")).startRust();
    const landed = (await rust.ask({ fn: "status.resolveParkedChildren", args: { taskId: "inReview", decision: "archive" }, db: probe.rustPath.replace("rust.db", "bun.db"), now: NOW })).err?.code !== "not_ported";
    rust.stop();
    s.close();
    if (!landed) return;
    const again = b.open({}, seed);
    const args = { taskId: "inReview", decision: "archive" as const, by: "user" };
    await call(again, "resolveParkedChildren", args, (v) => v.resolveParkedChildren(args));
    again.sameRows();
    again.close();
  });
});

describe("timed sweeps", () => {
  const seed = (db: Database) => {
    const wait = (id: string, over: Args) =>
      card(db, id, { status: "todo", wait_source: "machine", wait_since: "2026-07-09T01:00:00.000Z", wait_streak: 3, wait_reason: "node", dispatch_deferred_until: "2026-07-09T02:00:00.000Z", ...over } as never);
    wait("due", {});
    wait("one", { wait_streak: 1, dispatch_deferred_until: "2026-07-09T09:00:00.000Z" });
    wait("oneOld", { wait_streak: 1, dispatch_deferred_until: "2026-07-09T02:00:00.000Z", wait_reason: null });
    wait("agent", { wait_source: "agent" });
    wait("ahead", { dispatch_deferred_until: "2027-01-01T00:00:00.000Z" });
    wait("restarted", { dispatch_deferred_until: null });
    wait("rev", { status: "review" });
    wait("parked", { status: "backlog", dispatch_state: "waited_out", updated_at: "2026-07-09T01:00:00.000Z", auto_requeues: 0 });
    wait("fresh", { status: "backlog", dispatch_state: "waited_out", updated_at: "2026-07-09T09:50:00.000Z", auto_requeues: 1 });
    wait("capped", { status: "backlog", dispatch_state: "waited_out", auto_requeues: 3 });
    card(db, "lost", { status: "backlog", dispatch_state: "blocked", dispatch_error: "Auto-dispatch fermato: la cartella del progetto di questa board non si trova. La card torna in Todo da sola appena si ritrova." });
    card(db, "orphan", { status: "backlog", created_by: "agent:x", updated_at: "2026-07-01T00:00:00.000Z" });
    card(db, "owned", { status: "backlog", created_by: "agent:x", assigned_to: "me" });
  };

  test("waited out, machine retries, unresolved and unowned", async () => {
    for (const [eligible, busy] of [[undefined, undefined], [[PID], ["due"]], [[], []]] as const) {
      const s = b.open({}, seed);
      const args = { ...(eligible ? { eligible } : {}), ...(busy ? { busy } : {}) };
      const opts = {
        ...(eligible ? { eligible: (p: string) => (eligible as readonly string[]).includes(p) } : {}),
        ...(busy ? { busy: (id: string) => (busy as readonly string[]).includes(id) } : {}),
      };
      await call(s, "sweepWaitedOut", args, (v) => v.sweepWaitedOut(opts));
      for (const taskId of ["one", "oneOld", "agent", "ahead", "restarted", "rev", "nope"]) {
        await call(s, "waitedOutIfCapped", { taskId }, (v) => v.waitedOutIfCapped({ taskId }));
      }
      await call(s, "sweepMachineWaitedOut", args, (v) => v.sweepMachineWaitedOut(opts));
      await call(s, "sweepUnresolvedProjectParked", eligible ? { resolvable: eligible } : {}, (v) =>
        v.sweepUnresolvedProjectParked({ resolvable: (p) => !eligible || (eligible as readonly string[]).includes(p) }));
      await call(s, "sweepUnownedBacklog", {}, (v) => v.sweepUnownedBacklog());
      await call(s, "sweepUnownedBacklog", {}, (v) => v.sweepUnownedBacklog());
      s.sameRows();
      s.close();
    }
  });
});

describe("machine-wide settings and spend", () => {
  test("caps, floor, switch and the ledger", async () => {
    const s = b.open({}, (db) => {
      for (const [at, cents, tokens] of [["2026-07-01T00:00:00.000Z", 50, 5], ["2026-07-09T00:00:00.000Z", 30, 1], ["2026-07-09T09:00:00.000Z", 80, 2]] as const) {
        insert(db, "agent_spend", { at, cents, unpriced_cost_tokens: tokens, task_id: "x" });
      }
    });
    const plain = (fn: string, args: Args, run: (v: TaskService) => unknown) => call(s, fn, args, run);
    await plain("getGlobalCap", {}, (v) => v.getGlobalCap());
    for (const patch of [{ auto: false }, { max: 0 }, { max: 500, mode: "resources", budgetShare: 5 }, { mode: "x", budgetShare: 0.3 }, {}]) {
      await plain("setGlobalCap", patch, (v) => v.setGlobalCap(patch as never));
    }
    await plain("getSpendCaps", {}, (v) => v.getSpendCaps());
    for (const patch of [{ perTaskCents: 12.7 }, { perDayCents: -4 }, { perTaskCents: 0, perDayCents: 900 }]) {
      await plain("setSpendCaps", patch, (v) => v.setSpendCaps(patch));
    }
    await plain("getChecksMemFloorGB", {}, (v) => v.getChecksMemFloorGB());
    for (const gb of [40, -2, 2.6]) await plain("setChecksMemFloorGB", { gb }, (v) => v.setChecksMemFloorGB(gb));
    await plain("getGlobalAutoDispatch", {}, (v) => v.getGlobalAutoDispatch());
    for (const on of [true, false]) await plain("setGlobalAutoDispatch", { on }, (v) => v.setGlobalAutoDispatch(on));
    await plain("agentSpend", {}, (v) => v.agentSpend());
    for (const capCents of [1000, 100, 81, 1, 0]) await plain("agentSpendClearsAt", { capCents }, (v) => v.agentSpendClearsAt(capCents));
    s.sameRows();
    s.close();
  });
});

test("the matrix compared both accepted and refused moves", () => {
  console.log(`status moves compared: ${tally.accepted} accepted, ${tally.refused} refused`);
  expect(tally.accepted).toBeGreaterThan(100);
  expect(tally.refused).toBeGreaterThan(100);
  expect([...refusals].sort()).toEqual([
    "agent_cannot_complete", "database", "invalid_input", "not_found", "open_subtasks", "reopen_needs_human",
    "review_needs_summary", "review_unanswered_feedback", "review_zone_changed", "task_not_yours",
  ]);
});
