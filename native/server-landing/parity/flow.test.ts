/**
 * The request flows of the landing crate against the Bun code they translate:
 * the same scripted board goes to both, and every call, the answer (errors
 * included) and the card left behind must be the same.
 *
 *   cargo build --manifest-path native/server-landing/Cargo.toml --bin driver_flow
 *   bun test ./native/server-landing/parity/flow.test.ts
 *
 * No program runs and nothing reaches GitHub.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { hostname } from "node:os";
import { join } from "node:path";
import { createTasksChecksDelivery } from "../../../server/routes/tasks-checks-delivery";
import { createTasksLand } from "../../../server/routes/tasks-land";
import { dice } from "./github-driver";
import { installSpies, setWorld, startDriver, World, type Json } from "./flow-world";

const ROOT = join(import.meta.dir, "../../..");
let driver: ReturnType<typeof startDriver>;
const lanes = process.env.TOPICS_CHECKS_LANES;
beforeAll(() => { process.env.TOPICS_CHECKS_LANES = "2"; installSpies(); driver = startDriver(); });
afterAll(() => {
  driver.stop();
  mock.restore();
  if (lanes === undefined) delete process.env.TOPICS_CHECKS_LANES;
  else process.env.TOPICS_CHECKS_LANES = lanes;
});

/** Lets every promise Bun left floating finish. */
const settle = async (world: World) => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  for (const job of world.later.splice(0)) job();
};

const ticket = (t: Json) => (t ? { phase: t.phase, outcome: t.outcome ?? null, reason: t.reason ?? null, error: t.error ?? null, ahead: t.ahead } : null);

async function bun(op: string, input: Json): Promise<Json> {
  const world = new World(input.script);
  setWorld(world);
  for (const row of input.pending ?? []) {
    world.db.run("INSERT INTO pending_deliveries (task_id, pathname, body_json, commit_sha, created_at, rounds) VALUES (?, ?, ?, ?, '', ?)",
      [row.task, row.pathname, JSON.stringify(row.body), row.commit ?? null, row.rounds ?? 0]);
  }
  const id = input.script.task.id, project = input.script.task.projectId;
  const out: Json = {};
  const warn = console.warn, error = console.error, log = console.log;
  console.warn = console.error = console.log = () => {};
  try {
    const isChecks = ["checks", "remember", "resume", "chat"].includes(op);
    const land = isChecks ? null : createTasksLand(world.core(), world.late());
    const gate = isChecks ? createTasksChecksDelivery(world.core(), world.late()) : null;
    const opts = {
      force: input.force === true, noRealign: input.noRealign === true, signer: input.signer,
      ...(input.recheck === undefined ? {} : { recheck: async () => { if (input.recheck?.throw) throw new Error(input.recheck.throw); return input.recheck; } }),
    };
    try {
      let value: Json = null;
      switch (op) {
        case "land": { const done = (await land!.landTask(project, id, opts))!; value = { outcome: done.outcome ?? null, reason: done.reason ?? null }; break; }
        case "enqueue": { land!.enqueueLand(project, id, opts); value = ticket(await land!.landings.whenSettled(id)); break; }
        case "onDone": { const asked = land!.enqueueLandOnDone(project, id, input.branch); value = asked ? ticket(await land!.landings.whenSettled(id)) : null; break; }
        case "holdDone": value = land!.holdDoneForSilentCi(project, id); break;
        case "liveness": {
          const live = land!.cardTurnIsLive(world.task);
          // Bun closes the orphans inside `afterDelivery`: the count is read off the calls.
          land!.afterDelivery(project, id);
          value = [live, world.calls.filter((c) => c[0] === "finishAttempt").length, land!.runningAttempts(id).length];
          break;
        }
        case "cut": value = land!.cutLiveTurn(world.task, "why", "superseded" as never); break;
        case "sweep": value = await land!.sweepAutoLand(); break;
        case "green": land!.startScheduledPassOnGreen(world.task); await new Promise((r) => setTimeout(r, 520)); break;
        case "checks": {
          const leg = async () => {
            const got: Json = await gate!.runChecksGate(id, project, 1, undefined, input.fresh === true);
            return got && "interrupted" in got ? { interrupted: true } : got;
          };
          value = await leg();
          if (input.twice) value = [value, await leg()];
          break;
        }
        case "remember": gate!.rememberDelivery(id, input.pathname, input.body); gate!.settleDelivery(id); await new Promise((r) => setTimeout(r, 20)); break;
        case "resume": gate!.resumePendingDeliveries(); await new Promise((r) => setTimeout(r, 20)); break;
        case "chat": gate!.tellChatAboutChecksWait("topic:abcd", input.topic ?? null, id, project, world.task); break;
      }
      await settle(world);
      out.value = value ?? null;
    } catch (e) {
      await settle(world);
      out.error = (e as Error).message;
    }
  } finally {
    console.warn = warn; console.error = error; console.log = log;
  }
  out.calls = world.calls;
  out.task = world.task;
  out.pendingRows = world.db.query("SELECT task_id, commit_sha, rounds FROM pending_deliveries").all();
  return JSON.parse(JSON.stringify(out));
}

/** What both sides must agree on. */
const seen = (r: Json) => ({
  value: r.value, error: r.error, calls: r.calls, rows: r.pendingRows,
  card: ["status", "landIntent", "humanAsk", "checksState", "checksCommit", "landingState"].map((f) => r.task?.[f] ?? null),
});

async function same(op: string, input: Json, label: unknown = ""): Promise<Json> {
  const [ours, theirs] = [await bun(op, input), await driver.ask({ op, ...input })];
  expect({ label, input, ...seen(theirs) }).toEqual({ label, input, ...seen(ours) });
  return ours;
}

const A = "a1".repeat(20), M = "d4".repeat(20), R = "e5".repeat(20);
const card = (over: Json = {}): Json => ({
  id: "t1", projectId: "p1", text: "A title", description: "about", status: "review", doneActor: null, deliveryBranch: "topics/x", deliveryCommit: A,
  priorBranch: null, assignedTopicId: null, dispatchState: null, checksState: "pass", checksCommit: A, checks: [{ name: "unit", cmd: "bun test", ok: true }],
  humanAsk: null, landingState: null, labels: [], landIntent: null, updatedAt: "2026-01-01T00:00:00.000Z", reviewAt: "2026-01-01T00:00:00.000Z", ...over,
});
const settings = (over: Json = {}) => ({ reviewChecks: [{ name: "unit", cmd: "bun test" }], dispatchAutoMerge: true, ...over });
const merged = (over: Json = {}) => ({
  status: "merged", commit: M, branch: "topics/x", repoPath: ROOT, touchedClient: false, touchedServer: false, touchedNative: false,
  landedNotLive: false, checkoutBranch: "main", deliveryDrift: null, realigned: null, ...over,
});
const base = (answers: Json = {}, over: Json = {}): Json => ({
  script: { task: card(over), comments: [], children: [], answers: { settings: settings(), hostname: [hostname()], serverRepo: ROOT, confirm: [true], merge: [merged()], ...answers } },
});

const CODES = ["no-branch", "branch-missing", "repo-unresolved", "unisolable", "foreign-commits", "dirty-checkout", "dirty-overlap", "untracked-collision",
  "worktree-add-failed", "base-diverged", "realign-blocked", "realign-needed", "realign-gates-red", "realign-gates-red-kept", "realign-gates-unmeasured",
  "branch-stale", "delivery-absent", "not-as-measured", "auto-land-stopped", "pull-request-land-failed", "pull-request-waiting-ci", "merge-group-red",
  "merge-queue-ejected-red", "attribution", "base-unrefreshed", "not-on-main", "internal-error", "work-unclear", undefined];

function mergeResult(d: ReturnType<typeof dice>): Json {
  return d.one<() => Json>([
    () => merged({
      touchedClient: d.chance(0.4), touchedServer: d.chance(0.4), touchedNative: d.chance(0.3), landedNotLive: d.chance(0.2),
      deliveryDrift: d.one([null, null, "drifted"]), realigned: d.one([null, null, "main merged in"]), repoPath: d.one([ROOT, ROOT, "/nowhere"]),
    }),
    () => ({ status: "conflict", branch: "topics/x", ...d.one([{}, { conflictFiles: [] }, { conflictFiles: ["a.ts", "b.ts"] }, { realignConflict: { behind: 3, files: ["c.ts"] } }, { realignConflict: { behind: 1, files: [] } }]) }),
    () => ({ status: "nothing", branch: "topics/x", deliveryDrift: d.one([null, "drifted"]), ...d.one([{}, { onMain: { commit: M, repoPath: ROOT } }]) }),
    () => { const code = d.one(CODES); return { status: "skipped", reason: `because ${code}`, ...(code ? { code } : {}), ...(d.chance(0.2) ? { note: "a note" } : {}) }; },
    () => ({ throw: "git exploded" }),
  ])();
}

function landScript(d: ReturnType<typeof dice>): Json {
  const answers: Json = {
    merge: [mergeResult(d)],
    confirm: [d.one([true, true, false, null, { throw: "no main" }])],
    push: [d.one([null, null, "rejected", { throw: "offline" }])],
    release: [d.one(["off", "off", "started", "already", { throw: "no release" }])],
    build: [d.one([{ code: 0 }, { code: 1, stderr: "boom" }, { code: 1, artifact: "public/index.html" }])],
    checkout: [d.one([{ cwd: "/wt", commit: A }, null])],
    ownFiles: [d.one([[], ["a.ts"], null])],
    redStop: [d.one([null, null, null, "main is red", { throw: "gh down" }])],
    sight: [d.one([null, null, null, null, "nobody looked"])],
    repoPath: [d.one([ROOT, ROOT, null])],
    alreadyProof: [d.one([null, null, null, null, M, { throw: "no" }])],
    workThere: [d.one([true, true, true, false, "unclear"])],
    prProof: [d.one([null, null, null, M])],
    outside: [d.one([null, null, R, { throw: "no git" }])],
  };
  if (d.chance(0.25)) answers.streams = d.one([[], ["topic:abcdefgh"]]);
  if (d.chance(0.3)) answers.attempts = [{ id: "at1", state: "running", topicId: d.one([null, "abcdefgh-1"]) }, { id: "at2", state: "failed" }];
  if (d.chance(0.1)) answers.noDispatcher = true;
  if (d.chance(0.1)) answers.refuseMove = [true];
  if (d.chance(0.05)) answers.commentThrows = d.one(["Mergiato", "Land NON riuscito", "Riallineato"]);
  if (d.chance(0.05)) answers.boardMode = "after";
  const script = base(answers, {
    status: d.one(["review", "review", "done", "in_progress", "todo"]), doneActor: d.one([null, "human", "agent"]),
    deliveryCommit: d.one([A, A, A, null]), deliveryBranch: d.one(["topics/x", "topics/x", null]), priorBranch: d.one([null, "old/branch"]),
    assignedTopicId: d.one([null, "abcdefgh-zz"]), dispatchState: d.one([null, null, "working"]), checksState: d.one(["pass", "pass", "pass", "fail", "running", "unknown", null]),
    landingState: d.one([null, null, "landed"]), humanAsk: d.one([null, null, "really?"]),
  });
  if (d.chance(0.15)) script.script.children = [{ id: "c1", status: "todo", text: "open step" }];
  script.script.rows = { landing_witnessed: d.one([0, 1]), claude_task_id: d.one([null, "main-ci-red:abc"]) };
  Object.assign(script, { force: d.chance(0.2), noRealign: d.chance(0.3), signer: d.one([undefined, "Guest"]) });
  const recheck = d.one([undefined, undefined, null, "a person spoke", { throw: "recheck broke" }]);
  if (recheck !== undefined) script.recheck = recheck;
  return script;
}

describe("the land", () => {
  test("every outcome of the merge, against every card", async () => {
    const d = dice(11);
    const results = new Set<string>();
    for (let i = 0; i < 2500; i++) {
      const out = await same("land", landScript(d), i);
      results.add(out.error ? "error" : out.value.outcome);
    }
    expect([...results].sort()).toEqual(["error", "landed", "skipped", "unlanded", "unverifiable", "waiting"]);
  }, 60_000);

  test("a delivery on main with a commit left on its branch holds the card, and says which", async () => {
    for (const proof of [{ alreadyProof: [M] }, { alreadyProof: [null], prProof: [M] }]) {
      const held = await same("land", base({ repoPath: [ROOT], outside: [R], ...proof }, { landIntent: "human" }));
      expect([held.value.outcome, held.task.status, held.task.landIntent]).toEqual(["skipped", "review", null]);
      expect(held.calls.some((c: Json) => c[0] === "comment" && c[3].startsWith("La card non si chiude: "))).toBe(true);
      // A git that does not answer says nothing about the branch: the approval stays and the land waits.
      const silent = await same("land", base({ repoPath: [ROOT], outside: [{ throw: "no git" }], ...proof }, { landIntent: "human" }));
      expect([silent.value.outcome, silent.task.status, silent.task.landIntent]).toEqual(["waiting", "review", "human"]);
      const whole = await same("land", base({ repoPath: [ROOT], outside: [null], ...proof }));
      expect([whole.value.outcome, whole.task.status]).toEqual(["landed", "done"]);
    }
  });

  test("a land that waits on a measure or a silent CI says so, one that was never measured queues the bar", async () => {
    const silent = { name: "ci", cmd: "github-ci:unit", ok: false, notMeasured: true };
    for (const over of [{ checksState: "running" }, { checksState: "unknown", checks: [silent] }, { checksState: null, checks: [] }, { checks: [{ cmd: "other", ok: true }] }]) {
      for (const unmeasured of [true, false]) {
        for (const force of [false, true]) {
          await same("land", { ...base({ unmeasured: [unmeasured] }, over), force }, over);
        }
      }
    }
  });

  test("a host with no automatic merge, a card that is gone, and a board that cannot be read", async () => {
    await same("land", base({ noAutoMerge: true }));
    await same("land", base({ gone: true }));
    await same("land", base({ noSettings: true }));
  });

  test("the queue's ticket carries the outcome or the error", async () => {
    for (const merge of [merged(), { throw: "git exploded" }, { status: "conflict", branch: "topics/x" }]) {
      await same("enqueue", base({ merge: [merge] }));
    }
    await same("enqueue", base({ ciEnter: [true], ciPending: [["t0", "t1"]] }));
  });

  test("reaching Done merges only where the board says so", async () => {
    for (const over of [{}, { settings: settings({ dispatchAutoMerge: false }) }, { noSettings: true }]) {
      await same("onDone", { ...base(over, { status: "done" }), branch: "topics/x" });
    }
  });

  test("a drag into Done with a silent CI is held in review", async () => {
    const d = dice(3);
    for (let i = 0; i < 300; i++) {
      const script = base({ boardMode: d.one(["off", "before", "after"]) }, {
        status: d.one(["review", "review", "done"]), deliveryBranch: d.one(["b", "b", null]), checksState: d.one(["unknown", "unknown", "pass", null]),
        checks: d.one([[{ cmd: "github-ci:unit", notMeasured: true, ok: false }], [{ cmd: "bun test", ok: true }], []]), landingState: d.one([null, "landed"]),
      });
      script.script.rows = { claude_task_id: d.one([null, null, "main-ci-red:x"]), landing_witnessed: d.one([0, 1]) };
      await same("holdDone", script, i);
    }
  });
});

describe("turns", () => {
  test("which card has a live turn, what is cut, and which attempts are orphans", async () => {
    const d = dice(7);
    for (let i = 0; i < 400; i++) {
      const answers: Json = { attempts: d.many(3, () => ({ id: `a${d.below(9)}`, state: d.one(["running", "running", "failed"]), topicId: d.one([null, "abcdefgh-1", "zzzzzzzz-2"]) })) };
      if (d.chance(0.7)) answers.streams = d.many(2, () => d.one(["topic:abcdefgh", "topic:zzzzzzzz", "topic:qqqqqqqq"]));
      const script = base(answers, { status: d.one(["review", "in_progress"]), assignedTopicId: d.one([null, "abcdefgh-9", "qqqqqqqq-1"]), dispatchState: d.one([null, "working", "done"]), deliveryCommit: d.one([A, null]) });
      await same("cut", script, i);
      await same("liveness", script, i);
    }
  });
});

describe("the sweep", () => {
  test("every review card gets the same treatment", async () => {
    const d = dice(19);
    for (let i = 0; i < 1200; i++) {
      const yes = () => [d.chance(0.5)];
      const script = base({
        unmeasured: yes(), measuring: [d.chance(0.2)], freeSlot: yes(), conflictProbe: [d.chance(0.2)], bounced: yes(), delegated: yes(), due: yes(),
        memoryBrake: [d.chance(0.15)], running: [d.one([0, 0, 1, 2])], askClass: [d.one(["agent", "person"])],
        rules: { scheduledReviewMinutes: d.one([0, 30]), reviewerCovers: d.one([[], [], ["docs"]]), reviewerModels: [], personPaths: [] },
        doors: [d.many(3, () => d.one(["close", "closeWithProof", "land", "clear"]))],
        outcome: [d.one(["skipped", "person", "unmeasured", { throw: "model down" }])],
        ciPending: [d.one([[], ["t1"]])], files: [d.one([["server/a.ts"], ["docs/a.md"], null])],
        integrationRepo: [d.one(["/repo", null])],
      }, {
        checksState: d.one(["pass", "pass", "fail", "unknown", "running", null]), landIntent: d.one([null, null, "human", "auto"]),
        humanAsk: d.one([null, null, "which one?"]), deliveryCommit: d.one([A, A, null]), deliveryBranch: d.one(["topics/x", null]),
        labels: d.one([[], [{ label: "invisibile" }]]), checks: d.one([[{ cmd: "bun test", name: "unit", ok: true }], [{ cmd: "github-ci:x", name: "ci", ok: false, notMeasured: true }], []]),
      });
      script.script.rows = { description: d.one(["x", "BOUNCE-CAP"]), human_ask_by: d.one(["agent", null]), archived: d.one([0, 0, 1]) };
      script.script.comments = d.many(3, () => ({
        author: d.one(["user", "system", "agent:x"]), kind: d.one(["comment", "service"]),
        content: d.one(["hello", "Decidi tu, con la consigliata: x", "Ripasso"]), createdAt: d.one(["2025-12-31T00:00:00.000Z", "2026-02-01T00:00:00.000Z"]),
      }));
      await same("sweep", script, i);
    }
  }, 60_000);

  test("a bar that turned green starts the pass at once", async () => {
    for (const over of [{}, { landIntent: "human" }, { status: "done" }]) {
      await same("green", base({ due: [true], rules: { scheduledReviewMinutes: 10, reviewerCovers: [], reviewerModels: [], personPaths: [] }, integrationRepo: ["/repo"], doors: [["land"]] }, over));
    }
  });

  test("the reviewer's model session, and a diff it could not read whole", async () => {
    const d = dice(23);
    for (let i = 0; i < 60; i++) {
      const script = base({
        due: [true], rules: { scheduledReviewMinutes: 10, reviewerCovers: [], reviewerModels: ["m"], personPaths: [] }, integrationRepo: ["/repo"], doors: [["sense"]],
        diff: [d.one(["diff text", null])], clipped: [d.chance(0.5)], sense: [d.one([{ kind: "ok", note: "done: x" }, { kind: "person", why: "x" }, { throw: "no model" }])],
      });
      await same("sweep", script, i);
    }
  });
});

const CHECKS = [{ name: "unit", cmd: "bun test" }, { name: "lint", cmd: "bun lint" }, { name: "ci", cmd: "github-ci:unit" }];

describe("the checks round", () => {
  test("every round of the gate", async () => {
    const d = dice(29);
    const kinds = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const declared = d.one([CHECKS, CHECKS, CHECKS.slice(0, 2), []]);
      const answers: Json = {
        settings: settings({ reviewChecks: declared }),
        checkout: d.one([[{ cwd: "/wt", commit: A }], [{ cwd: "/wt", commit: null }], [null], [{ cwd: "/wt", commit: A }, { cwd: "/wt", commit: M }]]),
        queue: [d.one(["on", "off", "unknown"])], red: [d.one([[], [], ["bun lint"], ["bun run test:touched:review"]])],
        ci: d.chance(0.8) ? [d.one(["green", "red", "silent", { throw: "gh down" }]), d.one(["green", "silent"])] : undefined,
        touched: [d.chance(0.5)], ownChecks: [d.one([[], [{ name: "gates:fast", cmd: "bun run gates:fast" }]])],
        interruptions: [d.one([0, 2])], macOnly: [d.chance(0.2)], delegate: [d.chance(0.2)], commitsSince: [d.one([null, [], [{ files: ["docs/x.md"] }]])],
        gateRunning: [d.chance(0.1)], gateVerdict: [d.chance(0.1)], swapInterrupted: [d.chance(0.1)],
        legPending: [d.chance(0.1)], stopping: d.one([[false], [false], [false], [true], [false, true]]), aborted: d.one([[false], [false], [false, true]]), runSwaps: [d.chance(0.05)],
      };
      if (!answers.ci) delete answers.ci;
      if (d.chance(0.6)) answers.realign = [d.one([{ ok: true }, { ok: true, note: "merged main", commit: M }, { ok: false, reason: "conflict" }, { ok: false, reason: "gate", kept: true }, { ok: false, reason: "slow", unmeasured: true }, { throw: "boom" }])];
      if (d.chance(0.2)) answers.freeGate = [d.chance(0.5)];
      if (d.chance(0.05)) answers.noCheckoutDoor = true;
      if (d.chance(0.05)) answers.commentThrows = "summary";
      const script = base(answers, {
        status: "in_progress", checksState: d.one([null, "fail", "running", "pass"]), checksCommit: d.one([null, A, "0000000"]),
        checks: d.one([[], [{ name: "ci", cmd: "github-ci:unit", ok: false, tail: "(fail) x\nserver/a.ts" }], [{ name: "unit", cmd: "bun test", ok: true }, { name: "lint", cmd: "bun lint", ok: true }]]),
      });
      const out = await same("checks", { ...script, fresh: d.chance(0.1), twice: d.chance(0.1) }, i);
      for (const v of [out.value].flat()) kinds.add(v === null ? "null" : Object.keys(v)[0]!);
    }
    expect([...kinds].sort()).toEqual(["interrupted", "null", "ok", "pending"]);
  }, 60_000);

  test("a delivery whose client left is sent again, and a coordinator proves who it is", async () => {
    for (const pathname of ["/api/sessions/topic%3Aab/tasks/t1", "/api/orchestrator-sessions/topic%3Aab/tasks/t1"]) {
      for (const gateRunning of [false]) {
        await same("remember", { ...base({ gateRunning: [gateRunning] }, { status: "in_progress" }), pathname, body: { status: "review", summary: "s" } });
      }
    }
  });

  test("the deliveries of the previous process come back, at most three times", async () => {
    const d = dice(31);
    for (let i = 0; i < 300; i++) {
      const script = base({ settings: settings({ reviewChecks: CHECKS }) }, {
        status: d.one(["in_progress", "in_progress", "review", "backlog"]), checksCommit: d.one([A, null]), checksState: d.one(["running", "pass", null]),
        checks: d.one([[], [{ name: "unit", cmd: "bun test", ok: true }, { name: "lint", cmd: "bun lint", ok: true }], [{ name: "unit", cmd: "bun test", ok: false }]]),
      });
      const pending = [{ task: d.one(["t1", "t1", "gone"]), pathname: "/api/sessions/s/tasks/t1", body: { status: "review" }, commit: d.one([A, null]), rounds: d.one([0, 2, 3, 7]) }];
      await same("resume", { ...script, pending }, i);
    }
  }, 60_000);

  test("the agent's chat sees the wait", async () => {
    for (const toolCall of ["call-1", null]) {
      for (const topic of ["topic-1", null]) {
        await same("chat", { ...base({ toolCall: [toolCall] }, { checksProgress: { done: 1, total: 3 } }), topic });
      }
    }
  });
});
