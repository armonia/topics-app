/**
 * Who does each step of a card, and "I'll take it" / "give it back", through the
 * real router, a real database and a real git branch.
 * @covers KANBAN-RECON-03, KANBAN-RECON-04
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import { cardOwners, isHeld, markConflictForPerson, markConflictResolvedByAi } from "../services/step-owners";
import { turnOf } from "../../shared/step-owners";
import { mintSessionToken, sessionHeaders } from "../../scripts/lib/bridge/session-token";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { call, freshDb, makeCtx, rawCall } from "./tasks-test-support";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const PERSON = { "X-Topics-Action-Origin": "interface" };
const AGENT = { "X-Topics-Action-Origin": "interface", Authorization: "Bearer gateway-token" };
const MERGED = { status: "merged", commit: "f".repeat(40) };

let db: Database; let svc: TaskService; let repo: string;
let merges: string[]; let resumed: Array<[string, string]>; let aborted: string[]; let queued: string[]; let reviews: string[];
let sweep: () => Promise<number>;
let router: ReturnType<typeof createTasksRouter>;

const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv(), encoding: "utf8" }).trim();
/** A commit on the card's branch; returns its sha. */
function commit(file: string, content: string): string {
  writeFileSync(join(repo, file), content);
  git("add", file);
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", `change ${file}`);
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  db = freshDb(); svc = createTaskService(db);
  db.run("CREATE TABLE board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  merges = []; resumed = []; aborted = []; queued = []; reviews = [];
  repo = mkdtempSync(join(tmpdir(), "step-owners-"));
  git("init", "-q", "-b", "topics/card");
  commit("a.md", "one");
  router = createTasksRouter(makeCtx(db, []), {
    onEnterTodo: (_p: string, id: string) => { queued.push(id); }, onLeaveTodo() {}, onBlockerDone() {},
    resume: async (id: string, message: string) => { resumed.push([id, message]); },
  } as never, {
    abortTurn: async (key: string) => { aborted.push(key); },
    hasLiveTurn: () => false,
    taskCheckoutRef: async () => ({ cwd: repo, commit: git("rev-parse", "HEAD") }),
    taskDeliveryRef: async () => ({ branch: "topics/card", commit: git("rev-parse", "HEAD"), repoPath: repo }),
    ownCommitFiles: async () => [{ path: "a.md", added: true }],
    deliveryFiles: async () => deliveryFiles,
    deliveryReferenced: async () => [],
    integrationRepo: async () => repo,
    liveTurnCount: () => 0,
    autoLandPollMs: 5,
    onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
    // No pull request here: a real `gh` can outlast the fixed waits of `settle`.
    reviewCiRun: async () => ({ code: 1, out: "" }),
    scheduledReviewDoors: {
      inspect: async () => ({ kind: "green", tested: ["a.test.ts"] }),
      sense: async (c: { deliveryCommit: string | null }) => { reviews.push(c.deliveryCommit!); return { kind: "ok", note: "does what the card asks" }; },
      falseMainClaims: async () => [],
      onMain: async () => false,
    },
    autoMerge: {
      tryMerge: async (taskId: string, _t: string, d: { beforeMerge?: (sha: string) => Promise<string | null>; commit: string | null }) => {
        const stop = await d.beforeMerge?.(d.commit ?? "");
        if (stop) return { status: "skipped", code: "auto-land-stopped", reason: stop };
        merges.push(taskId);
        return MERGED;
      },
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as never,
    confirmLandedOnMain: async () => true,
    stampLanding: async () => undefined,
  } as never);
  deliveryFiles = ["docs/a.md"];
});
afterEach(() => { rmSync(repo, { recursive: true, force: true }); });

let deliveryFiles: string[] = [];

async function card(): Promise<{ id: string; projectId: string }> {
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "a card" }))!.json();
  svc.updateBoardSettings("pX", { dispatchAutoMerge: true, reviewChecks: [{ name: "ok", cmd: "true" }] });
  return { id: t.id, projectId: "pX" };
}

/** In review on the branch head, with a green bar measured on it. */
function deliver(id: string, sha = git("rev-parse", "HEAD")): string {
  const bar = JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]);
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/card', delivery_commit = ?, checks_state = 'pass', checks_commit = ?, checks_json = ?, review_at = ?, updated_at = ? WHERE id = ?")
    .run(sha, sha, bar, new Date(Date.now() - 3_600_000).toISOString(), new Date().toISOString(), id);
  db.run("INSERT OR IGNORE INTO task_labels (task_id, label, source, created_at) VALUES (?, 'invisibile', 'derived', ?)", [id, new Date().toISOString()]);
  return sha;
}

async function settle(): Promise<void> {
  await sweep(); await Bun.sleep(150);
  await sweep(); await Bun.sleep(150);
}

/** Whose turn the card says it is, as the client computes it. */
const turnNow = (id: string) => {
  const t = svc.get(id)!.task;
  const reviewCleared = !!t.checks?.some((r) => r.cmd.startsWith("scheduled-review:") && r.ok);
  return turnOf({ ...t, reviewCleared, autoMergeIntent: t.autoMergeIntent });
};
const reviewed = (id: string, sha: string) => !!svc.get(id)!.task.checks?.some((r) => r.cmd === `scheduled-review:${sha.slice(0, 8)}` && r.ok);
const put = (id: string, step: string, owner: string | null, headers: Record<string, string> = PERSON) =>
  call(router, "PUT", `/api/boards/pX/tasks/${id}/step-owners`, { step, owner }, headers);
const owners = (id: string) => cardOwners(db, id, svc.getBoardSettings("pX").dispatchAutoMerge);
const claim = (id: string) => svc.claim({ taskId: id, cap: 5, maxAttempts: 5 });

describe("KANBAN-RECON-03: who does each step", () => {
  test("a person approves, the rest is AI: the AI review passes and the card waits", async () => {
    const { id } = await card();
    expect((await put(id, "approval", "person"))!.status).toBe(200);
    const sha = deliver(id);
    writeWorkflowRules(db, "*", { scheduledReviewMinutes: 10 }, new Date().toISOString());
    await settle();
    expect(reviewed(id, sha)).toBe(true);
    expect(merges).toEqual([]);
    expect(svc.get(id)!.task.status).toBe("review");
  }, 30_000);

  test("approval by AI merges only with a verdict from a reviewer and green checks on the head", async () => {
    const { id } = await card();
    const sha = deliver(id);
    await settle();
    expect(reviews).toEqual([sha]);
    expect(merges).toEqual([id]);
  }, 30_000);

  test("the head moves after the verdict: nothing merges until the new commit has its own", async () => {
    const { id } = await card();
    await put(id, "approval", "ai_ask");
    const first = deliver(id);
    await settle();
    expect(reviewed(id, first)).toBe(true);
    // A commit lands on the branch after the verdict, then the person lets the AI approve.
    const second = commit("b.md", "two");
    await put(id, "approval", "ai");
    await sweep(); await Bun.sleep(150);
    expect(merges).toEqual([]);
    // The server read the new head by itself: it is the delivery now, with no verdict and no bar of its own.
    expect(svc.get(id)!.task.deliveryCommit).toBe(second);
    expect(reviewed(id, second)).toBe(false);
    deliver(id, second);
    // The reviewer's interval has passed since its pass on the first commit.
    db.prepare("UPDATE tasks SET ai_review_reminded_at = NULL WHERE id = ?").run(id);
    await settle();
    expect(reviewed(id, second)).toBe(true);
    expect(merges).toEqual([id]);
  }, 30_000);

  test("an agent trying to remove `person` is refused at every door", async () => {
    const { id } = await card();
    await put(id, "approval", "person");
    expect((await put(id, "approval", "ai", AGENT))!.status).toBe(403);
    expect((await put(id, "approval", null, {}))!.status).toBe(403);
    for (const headers of [AGENT, {}]) {
      expect((await rawCall(router, "PATCH", `/api/boards/pX/tasks/${id}`, { auto_merge_intent: "yes" }, headers))!.status).toBe(403);
      expect((await rawCall(router, "PUT", "/api/boards/pX/step-owners", { step: "work", owner: "ai" }, headers))!.status).toBe(403);
      expect((await rawCall(router, "POST", `/api/boards/pX/tasks/${id}/give-back`, undefined, headers))!.status).toBe(403);
      expect((await rawCall(router, "POST", `/api/boards/pX/tasks/${id}/review-ok`, undefined, headers))!.status).toBe(403);
    }
    svc.updateBoardSettings("pX", { dispatchAutoMerge: false });
    expect((await rawCall(router, "PATCH", "/api/boards/pX/settings", { dispatchAutoMerge: true }, AGENT))!.status).toBe(403);
    // The session's own PATCH has no such field at all.
    expect((await call(router, "PATCH", `/api/sessions/s1/tasks/${id}`, { auto_merge_intent: "yes" }))!.status).not.toBe(200);
    expect(owners(id).approval).toBe("person");
    expect(svc.getBoardSettings("pX").dispatchAutoMerge).toBe(false);
  });

  test("changed mid-way: review from person to AI starts the reviewer on the delivered commit, losing nothing", async () => {
    const { id } = await card();
    await put(id, "review", "person");
    const sha = deliver(id);
    writeFileSync(join(repo, "uncommitted.txt"), "half done");
    svc.addComment({ taskId: id, author: "user", content: "keep this" });
    await settle();
    expect(reviews).toEqual([]);
    expect(merges).toEqual([]);
    await put(id, "approval", "person");
    await put(id, "review", "ai");
    await settle();
    expect(reviews).toEqual([sha]);
    const after = svc.get(id)!;
    expect(after.task.deliveryBranch).toBe("topics/card");
    expect(after.task.deliveryCommit).toBe(sha);
    expect(git("rev-parse", "topics/card")).toBe(sha);
    expect(readFileSync(join(repo, "uncommitted.txt"), "utf8")).toBe("half done");
    expect(after.comments.some((c) => c.content === "keep this")).toBe(true);
  }, 30_000);

  test("a person's review ok stands in for the reviewer, on that commit only", async () => {
    const { id } = await card();
    await put(id, "review", "person");
    deliver(id);
    await settle();
    expect(merges).toEqual([]);
    expect((await call(router, "POST", `/api/boards/pX/tasks/${id}/review-ok`, {}, PERSON))!.status).toBe(200);
    await settle();
    expect(reviews).toEqual([]);
    expect(merges).toEqual([id]);
  }, 30_000);

  test("reserved classes stay a person's with every step on AI", async () => {
    const { id } = await card();
    for (const step of ["work", "review", "approval", "conflict"]) await put(id, step, "ai");
    deliveryFiles = ["client/src/App.tsx"];
    deliver(id);
    await settle();
    expect(merges).toEqual([]);
    expect(svc.get(id)!.task.status).toBe("review");
    expect(turnNow(id)).toMatchObject({ who: "person", step: "review", reason: "approval_reserved" });
  }, 30_000);

  test("a reviewed delivery that is not technical: the card says a person looks at it", async () => {
    const { id } = await card();
    deliver(id);
    db.run("DELETE FROM task_labels WHERE task_id = ?", [id]);
    writeWorkflowRules(db, "*", { scheduledReviewMinutes: 10 }, new Date().toISOString());
    await put(id, "review", "ai");
    // With the board's review on, the reviewer's verdict stands in for the label: it lands alone.
    await settle();
    expect(merges).toEqual([id]);
    const other = await card();
    deliver(other.id);
    db.run("DELETE FROM task_labels WHERE task_id = ?", [other.id]);
    db.run("DELETE FROM board_workflow_rules");
    await put(other.id, "review", "ai");
    await settle();
    await settle();
    expect(merges).toEqual([id]);
    expect(turnNow(other.id)).toMatchObject({ who: "person", step: "approval", reason: "approval_reserved" });
  }, 30_000);

  test("conflict = ai_ask: after the AI resolved it the card says it is your turn, and the wait ends with your yes", async () => {
    const { id } = await card();
    await put(id, "conflict", "ai_ask");
    markConflictResolvedByAi(db, id);
    deliver(id);
    await settle();
    expect(merges).toEqual([]);
    expect(turnNow(id)).toMatchObject({ who: "person", step: "conflict", reason: "conflict_then_ask" });
    expect(turnNow(id)!.since).toBeTruthy();
    // The yes, from the card: the conflict is the AI's alone from now on, and it lands.
    await put(id, "conflict", "ai");
    expect(turnNow(id)).toMatchObject({ who: "ai", step: "approval", reason: "merging" });
    await settle();
    expect(merges).toEqual([id]);
  }, 30_000);

  test("the card's choice wins over the board's, and going back follows the board again", async () => {
    const { id } = await card();
    await call(router, "PUT", "/api/boards/pX/step-owners", { step: "work", owner: "person" }, PERSON);
    expect(owners(id).work).toBe("person");
    expect(claim(id)).toBeNull();
    await put(id, "work", "ai");
    expect(owners(id).work).toBe("ai");
    await put(id, "work", null);
    expect(owners(id).work).toBe("person");
    // `approval` on the board IS the merge switch.
    await call(router, "PUT", "/api/boards/pX/step-owners", { step: "approval", owner: "person" }, PERSON);
    expect(svc.getBoardSettings("pX").dispatchAutoMerge).toBe(false);
  });
});

describe("KANBAN-RECON-03: where the approval is a person's, no agent approves", () => {
  /** A shared credential, and the session token a chat's `review_task` carries. */
  const agents = () => [AGENT, sessionHeaders(mintSessionToken(topicsHome(), "s1"), "s1")];
  const approve = (id: string, headers: Record<string, string>) =>
    rawCall(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "approve", comment: "Landa su main" }, headers);

  async function everyDoorRefuses(id: string): Promise<void> {
    for (const headers of agents()) {
      expect((await approve(id, headers))!.status).toBe(403);
      expect((await rawCall(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "approve" }, headers))!.status).toBe(403);
      for (const comment of ["Landa su main", "Landa e pubblica"]) {
        expect((await rawCall(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "reject", comment }, headers))!.status).toBe(403);
      }
      expect((await rawCall(router, "POST", `/api/boards/pX/tasks/${id}/land`, {}, headers))!.status).toBe(403);
      expect((await rawCall(router, "PATCH", `/api/boards/pX/tasks/${id}`, { status: "done" }, headers))!.status).toBe(403);
      expect((await rawCall(router, "POST", `/api/boards/pX/tasks/${id}/comments`, { content: "Landa su main" }, headers))!.status).toBe(403);
    }
    await Bun.sleep(100);
    expect(merges).toEqual([]);
    expect(svc.get(id)!.task.status).toBe("review");
  }

  for (const [step, owner] of [["approval", "person"], ["approval", "ai_ask"], ["review", "person"], ["work", "ai_ask"]] as const) {
    test(`${step} = ${owner} on the card: an agent is refused, the person is not`, async () => {
      const { id } = await card();
      await put(id, step, owner);
      deliver(id);
      await everyDoorRefuses(id);
      expect((await approve(id, PERSON))!.status).toBeLessThan(300);
    }, 30_000);
  }

  test("a card a person took: an agent neither approves it nor sends it back", async () => {
    const { id } = await card();
    deliver(id);
    await call(router, "POST", `/api/boards/pX/tasks/${id}/take`, {}, PERSON);
    await everyDoorRefuses(id);
    for (const headers of agents()) {
      expect((await rawCall(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "reject", comment: "redo" }, headers))!.status).toBe(403);
    }
    expect(resumed).toEqual([]);
    expect((await approve(id, PERSON))!.status).toBeLessThan(300);
  }, 30_000);

  test("nobody chose anything on the card: a reviewing chat still approves", async () => {
    const { id } = await card();
    deliver(id);
    expect((await approve(id, AGENT))!.status).toBeLessThan(300);
  }, 30_000);
});

describe("KANBAN-RECON-03: the person's own push is read at every round", () => {
  /** The person works in their own clone and pushes: the card's checkout hears of it only by fetching. */
  function withOrigin() {
    const bare = mkdtempSync(join(tmpdir(), "step-owners-origin-"));
    const clone = mkdtempSync(join(tmpdir(), "step-owners-person-"));
    execFileSync("git", ["clone", "-q", "--bare", repo, bare], { env: gitEnv() });
    git("remote", "add", "origin", bare);
    execFileSync("git", ["clone", "-q", bare, clone], { env: gitEnv() });
    const theirs = (...args: string[]) => execFileSync("git", ["-c", "user.name=p", "-c", "user.email=p@example.com", ...args], { cwd: clone, env: gitEnv(), encoding: "utf8" }).trim();
    return {
      theirs,
      write: (file: string) => { writeFileSync(join(clone, file), "by hand"); theirs("add", file); theirs("commit", "-qm", file); },
      drop: () => { rmSync(bare, { recursive: true, force: true }); rmSync(clone, { recursive: true, force: true }); },
    };
  }

  for (const step of ["conflict", "approval"] as const) {
    test(`${step} = person: a pushed commit becomes the delivery, and the card stops saying conflict`, async () => {
      const { id } = await card();
      await put(id, step, "person");
      const first = deliver(id);
      if (step === "conflict") markConflictForPerson(db, id, first);
      const person = withOrigin();
      person.write("fixed.md");
      person.theirs("push", "-q", "origin", "topics/card");
      await sweep();
      const after = svc.get(id)!.task;
      expect(after.deliveryCommit).toBe(person.theirs("rev-parse", "HEAD"));
      expect(git("rev-parse", "topics/card")).toBe(after.deliveryCommit!);
      expect(turnNow(id)!.step).not.toBe("conflict");
      person.drop();
    }, 30_000);
  }

  test("a resolution rewritten by rebase is taken too, and uncommitted files stay", async () => {
    const { id } = await card();
    await put(id, "conflict", "person");
    const first = deliver(id);
    markConflictForPerson(db, id, first);
    const person = withOrigin();
    writeFileSync(join(repo, "uncommitted.txt"), "half done");
    person.theirs("commit", "-q", "--amend", "-m", "resolved by hand");
    person.theirs("push", "-qf", "origin", "topics/card");
    await sweep();
    expect(svc.get(id)!.task.deliveryCommit).toBe(person.theirs("rev-parse", "HEAD"));
    expect(readFileSync(join(repo, "uncommitted.txt"), "utf8")).toBe("half done");
    person.drop();
  }, 30_000);

  test("origin behind the local branch never moves it back", async () => {
    const { id } = await card();
    await put(id, "approval", "person");
    const person = withOrigin();
    const mine = commit("local.md", "not pushed yet");
    deliver(id);
    await sweep();
    expect(git("rev-parse", "topics/card")).toBe(mine);
    expect(svc.get(id)!.task.deliveryCommit).toBe(mine);
    person.drop();
  }, 30_000);
});

describe("KANBAN-RECON-04: I'll take it / give it back", () => {
  test("taken during a turn: the turn stops, the files stay, nothing else acts on the card", async () => {
    const { id } = await card();
    db.run("INSERT INTO topics (id) VALUES ('topic-01')");
    db.prepare("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'topic-01', dispatch_state = 'working' WHERE id = ?").run(id);
    writeFileSync(join(repo, "work.txt"), "uncommitted");
    expect((await call(router, "POST", `/api/boards/pX/tasks/${id}/take`, {}, PERSON))!.status).toBe(200);
    expect(aborted).toEqual(["topic:topic-01"]);
    expect(readFileSync(join(repo, "work.txt"), "utf8")).toBe("uncommitted");
    const task = svc.get(id)!.task;
    expect(task.status).toBe("in_progress");
    expect(task.assignedTopicId).toBe("topic-01");
    expect(svc.agentBarred(id)).toBe(true);
    // A person writing on it does not wake the agent either.
    await call(router, "POST", `/api/boards/pX/tasks/${id}/comments`, { content: "looking at it" }, PERSON);
    db.prepare("UPDATE tasks SET status = 'todo', assigned_topic_id = NULL WHERE id = ?").run(id);
    expect(claim(id)).toBeNull();
    deliver(id);
    await settle();
    expect(reviews).toEqual([]);
    expect(merges).toEqual([]);
  }, 30_000);

  test("given back after the person's commit: the next step starts from it, and the agent is told", async () => {
    const { id } = await card();
    db.run("INSERT INTO topics (id) VALUES ('topic-01')");
    db.prepare("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'topic-01' WHERE id = ?").run(id);
    await call(router, "POST", `/api/boards/pX/tasks/${id}/take`, {}, PERSON);
    const mine = commit("mine.md", "by hand");
    svc.addComment({ taskId: id, author: "user", content: "I fixed the edge case" });
    expect((await call(router, "POST", `/api/boards/pX/tasks/${id}/give-back`, {}, PERSON))!.status).toBe(200);
    expect(isHeld(db, id)).toBe(false);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]![1]).toContain(mine.slice(0, 7));
    expect(resumed[0]![1]).toContain("I fixed the edge case");
    expect(git("rev-parse", "HEAD")).toBe(mine);
  });

  test("given back in review: the delivery is read again from the person's commit", async () => {
    const { id } = await card();
    deliver(id);
    await call(router, "POST", `/api/boards/pX/tasks/${id}/take`, {}, PERSON);
    const mine = commit("mine.md", "by hand");
    await call(router, "POST", `/api/boards/pX/tasks/${id}/give-back`, {}, PERSON);
    expect(svc.get(id)!.task.deliveryCommit).toBe(mine);
  }, 30_000);

  test("only work handed back from a person wakes the card: a working agent gets no message", async () => {
    const { id } = await card();
    db.run("INSERT INTO topics (id) VALUES ('topic-01')");
    db.prepare("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'topic-01', dispatch_state = 'working' WHERE id = ?").run(id);
    await put(id, "work", "ai_ask");
    expect(resumed).toEqual([]);
    await put(id, "work", "person");
    await put(id, "work", "ai");
    expect(resumed.map(([taskId]) => taskId)).toEqual([id]);
  });

  test("chat to person: the quoted sentence hands the card over and stays on it", async () => {
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "from the chat" }))!.json();
    const door = `/api/sessions/s1/tasks/${t.id}/person`;
    expect((await call(router, "POST", door, {}))!.status).toBe(400);
    expect((await call(router, "POST", door, { quote: "give it to the AI", owner: "ai" }))!.status).toBe(403);
    expect((await call(router, "POST", door, { quote: "this one is mine", step: "review" }))!.status).toBe(200);
    expect(cardOwners(db, t.id, false).review).toBe("person");
    expect((await call(router, "POST", door, { quote: "questa la faccio io" }))!.status).toBe(200);
    expect(isHeld(db, t.id)).toBe(true);
    const got = svc.get(t.id)!;
    expect(got.comments.some((c) => c.content.includes("questa la faccio io"))).toBe(true);
    expect(got.task.ownership?.hold?.quote).toBe("questa la faccio io");
  });

  test("chat to AI: refused, and the person can from the card", async () => {
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "from the chat" }))!.json();
    const door = `/api/sessions/s1/tasks/${t.id}/person`;
    expect((await call(router, "POST", door, { quote: "this one is mine", step: "review" }))!.status).toBe(200);
    expect((await call(router, "POST", door, { quote: "give it to the AI", step: "review", owner: "ai" }))!.status).toBe(403);
    expect((await call(router, "POST", door, { quote: "I'll take it all" }))!.status).toBe(200);
    const got = svc.get(t.id)!;
    expect((await call(router, "POST", `/api/boards/${got.task.projectId}/tasks/${t.id}/give-back`, {}, AGENT))!.status).toBe(403);
    expect((await call(router, "PUT", `/api/boards/${got.task.projectId}/tasks/${t.id}/step-owners`, { step: "review", owner: "ai" }, AGENT))!.status).toBe(403);
    // The person, from the card, can.
    expect((await call(router, "PUT", `/api/boards/${got.task.projectId}/tasks/${t.id}/step-owners`, { step: "review", owner: "ai" }, PERSON))!.status).toBe(200);
    expect(cardOwners(db, t.id, false).review).toBe("ai");
  });

  test("the card says whose turn, for which step, why and since when", async () => {
    const { id } = await card();
    await put(id, "approval", "person");
    deliver(id);
    const t = svc.get(id)!.task;
    const view = (reviewCleared: boolean) => turnOf({ ...t, reviewCleared, autoMergeIntent: t.autoMergeIntent });
    expect(view(true)).toMatchObject({ who: "person", step: "approval", reason: "approval_by_person" });
    expect(view(false)).toMatchObject({ who: "ai", step: "review", reason: "review_by_ai" });
    expect(view(true)!.since).toBeTruthy();
    await call(router, "POST", `/api/boards/pX/tasks/${id}/take`, {}, PERSON);
    const taken = svc.get(id)!.task;
    expect(turnOf({ ...taken, reviewCleared: true, autoMergeIntent: taken.autoMergeIntent })).toMatchObject({ who: "person", reason: "taken", since: taken.ownership!.hold!.at });
  });
});
