/**
 * The reconciler acting through Topics: the retry cap of a merge, the whole
 * branch on main (real git), recovery of a dead turn, and the note that says why
 * a card stands still.
 * @covers KANBAN-RECON-01, KANBAN-RECON-02, KANBAN-RECON-07, KANBAN-RECON-08
 */
import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import { commitOutsideMain, type GitCall } from "../../server/services/branch-outside-main";
import { createReconcilerPass, MERGE_MAX_ATTEMPTS, MERGE_RETRY_MS, EFFECT_GRACE_MS } from "../../server/services/reconciler/pass";
import { scheduledReviewCmd } from "../../server/services/auto-land";
import { CONFLICT_BOUNCE_REASON } from "../../server/services/reconciler/decide";
import { createLedger } from "../../server/services/reconciler/ledger";
import { createTopicsEffects, STANDING_NOTE_PREFIX } from "../../server/services/reconciler-topics-effects";
import { createTopicsFacts } from "../../server/services/reconciler-topics-facts";
import { createTaskService } from "../../server/services/tasks";

const COMMIT = "c".repeat(40);
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function rig() {
  const db = new Database(":memory:");
  runMigrations(db, join(import.meta.dir, "../.."));
  const svc = createTaskService(db);
  const ledger = createLedger(db);
  const clock = { now: Date.now() };
  const world = { onMain: false, outside: null as string | null | undefined, lands: 0, recoveries: 0 };
  const facts = createTopicsFacts({
    svc,
    reviewRequired: () => false,
    turnAlive: () => false,
    machineBlock: () => null,
    quotaSpentUntil: () => null,
    landPending: () => false,
    landFailure: () => "push rejected",
    repoOf: async () => "/repo",
    branchExists: async () => true,
    onMain: async () => world.onMain,
    outsideMain: async () => world.outside,
    run: async (argv) => (argv[0] === "gh" ? { code: 0, out: "[]", err: "" } : { code: 0, out: "git@github.com:o/r.git\n", err: "" }),
  });
  const effects = createTopicsEffects({
    svc,
    recover: async () => { world.recoveries += 1; },
    // The land that always falls: accepted, and main never moves.
    relaunchLand: async () => { world.lands += 1; },
    outsideMain: async () => world.outside,
    changed: () => {},
    now: () => clock.now,
  });
  // A new pass each time is a restart: nothing but the database survives.
  const boot = () => createReconcilerPass({ ledger: createLedger(db), facts, effects, isActive: () => true, now: () => clock.now });
  ledger.setMode("p", "on", clock.now);
  const card = (set: string, ...args: Array<string | number>) => {
    const t = svc.create({ projectId: "p", text: "a card" });
    db.run(`UPDATE tasks SET ${set} WHERE id = ?`, [...args, t.id]);
    return t.id;
  };
  const inReview = () => card("status = 'review', delivery_commit = ?, delivery_branch = 'topics/x'", COMMIT);
  const notes = (id: string) => svc.get(id)!.comments.filter((c) => c.content.startsWith(STANDING_NOTE_PREFIX)).map((c) => c.content);
  const status = (id: string) => svc.get(id)!.task.status;
  return { db, svc, ledger, clock, world, boot, card, inReview, notes, status };
}

describe("a land that keeps falling", () => {
  it("is queued once per window, survives restarts, stops at the cap and writes why", async () => {
    const r = rig();
    const id = r.inReview();
    r.svc.setLandIntent({ taskId: id, who: "human" });
    await r.boot()();
    await r.boot()();
    expect(r.world.lands).toBe(1);
    for (let i = 0; i < 12; i++) { r.clock.now += EFFECT_GRACE_MS + MERGE_RETRY_MS; await r.boot()(); }
    expect(r.world.lands).toBe(MERGE_MAX_ATTEMPTS);
    expect(r.svc.get(id)!.task.landIntent).toBeFalsy();
    expect(r.notes(id)).toHaveLength(1);
    expect(r.notes(id)[0]).toContain("unione tentata 6 volte");
    expect(r.notes(id)[0]).toContain("push rejected");
    expect(r.notes(id)[0]).toContain("Tocca a: una persona");
    expect(r.ledger.card(id)!.decision.kind).toBe("person");

    // A person asks again: the count starts over.
    r.svc.setLandIntent({ taskId: id, who: "human" });
    r.clock.now += 60_000;
    await r.boot()();
    expect(r.world.lands).toBe(MERGE_MAX_ATTEMPTS + 1);
  });

  for (const who of ["auto", "human"] as const) {
    it(`never relaunches the ${who} land of a card marked "no"`, async () => {
      const r = rig();
      const id = r.inReview();
      r.svc.setLandIntent({ taskId: id, who });
      r.db.run("UPDATE tasks SET auto_merge_intent = 'no' WHERE id = ?", [id]);
      await r.boot()();
      expect(r.world.lands).toBe(0);
      expect(r.ledger.card(id)!.decision.kind).toBe("person");
    });
  }

  const choices: Array<[string, (r: ReturnType<typeof rig>, id: string) => void]> = [
    ["the approval asks a person", (r, id) => r.db.run("UPDATE tasks SET auto_merge_intent = 'ai_ask' WHERE id = ?", [id])],
    ["the review is a person's", (r, id) => r.db.run("INSERT INTO card_step_owners (card_id, step, owner) VALUES (?, 'review', 'person')", [id])],
    ["the work then asks a person", (r, id) => r.db.run("INSERT INTO card_step_owners (card_id, step, owner) VALUES (?, 'work', 'ai_ask')", [id])],
    ["the whole board asks a person", (r) => r.db.run("INSERT INTO board_step_owners (project_id, step, owner, updated_at) VALUES ('p', 'approval', 'ai_ask', '2026-12-24')")],
    ["a person took the card", (r, id) => r.db.run("INSERT INTO card_holds (card_id, held_by, held_at) VALUES (?, 'user', '2026-12-24')", [id])],
  ];
  /** A delivery the AI cleared, on a board that merges by itself, whose land fell: only a choice can stop it. */
  const cleared = (r: ReturnType<typeof rig>, who: "auto" | "human") => {
    r.db.run("INSERT INTO board_settings (project_id, dispatch_auto_merge) VALUES ('p', 1) ON CONFLICT(project_id) DO UPDATE SET dispatch_auto_merge = 1");
    const id = r.inReview();
    const review = { name: "Review", cmd: scheduledReviewCmd(COMMIT), ok: true, code: 0, ms: 0, timedOut: false, tail: "" };
    r.db.run("UPDATE tasks SET checks_json = ?, checks_state = 'pass', checks_commit = ? WHERE id = ?", [JSON.stringify([review]), COMMIT, id]);
    r.svc.setLandIntent({ taskId: id, who });
    return id;
  };
  for (const who of ["auto", "human"] as const) {
    it(`relaunches the ${who} land where every step is the AI's`, async () => {
      const r = rig();
      cleared(r, who);
      await r.boot()();
      expect(r.world.lands).toBe(1);
    });
    for (const [name, choose] of choices) {
      it(`leaves the ${who} land to a person when ${name}`, async () => {
        const r = rig();
        const id = cleared(r, who);
        choose(r, id);
        await r.boot()();
        expect(r.world.lands).toBe(0);
        expect(r.ledger.card(id)!.decision.kind).toBe("person");
      });
    }
  }

  it("never queues a land nobody decided", async () => {
    const r = rig();
    r.db.run("INSERT INTO board_settings (project_id, dispatch_auto_merge) VALUES ('p', 1) ON CONFLICT(project_id) DO UPDATE SET dispatch_auto_merge = 1");
    r.inReview();
    await r.boot()();
    expect(r.world.lands).toBe(0);
  });
});

describe("closing a card whose commit is on main", () => {
  it("closes it when the whole branch is there, with the proof on the thread", async () => {
    const r = rig();
    const id = r.inReview();
    r.world.onMain = true;
    await r.boot()();
    expect(r.status(id)).toBe("done");
  });

  it("keeps it open while another commit of the branch is outside main, and says so", async () => {
    const r = rig();
    const id = r.inReview();
    r.world.onMain = true;
    r.world.outside = "d".repeat(40);
    await r.boot()();
    r.clock.now += 10 * 60_000;
    await r.boot()();
    expect(r.status(id)).toBe("review");
    expect(r.notes(id)[0]).toContain("`dddddddddd` che non è su main");
  });

  it("does not close when it cannot tell", async () => {
    const r = rig();
    const id = r.inReview();
    r.world.onMain = true;
    r.world.outside = undefined;
    await r.boot()();
    expect(r.status(id)).toBe("review");
  });
});

describe("a card in progress with no live turn", () => {
  it("asks the dispatcher's recovery to take it up", async () => {
    const r = rig();
    r.svc.setGlobalAutoDispatch(true);
    r.card("status = 'in_progress', dispatch_state = 'working'");
    await r.boot()();
    expect(r.world.recoveries).toBe(1);
  });

  for (const [name, set] of [
    ["delivered by a node", "status = 'in_progress', dispatch_state = 'delivered'"],
    ["run by another machine", "status = 'in_progress', dispatch_state = 'working', machine_id = 'node-1'"],
    ["with its attempts used up", "status = 'in_progress', dispatch_state = 'failed'"],
  ] as const) {
    it(`leaves alone a card ${name}`, async () => {
      const r = rig();
      r.svc.setGlobalAutoDispatch(true);
      r.card(set);
      await r.boot()();
      expect(r.world.recoveries).toBe(0);
    });
  }
});

describe("no open card stands still without a reason and a time", () => {
  it("writes one note per card, within two passes, in every open column", async () => {
    const r = rig();
    const ids = [r.card("status = 'backlog'"), r.card("status = 'todo'"), r.inReview()];
    for (let i = 0; i < 3; i++) { await r.boot()(); r.clock.now += 10 * 60_000; }
    for (const id of ids) {
      expect(r.notes(id)).toHaveLength(1);
      expect(r.notes(id)[0]).toContain("Si riguarda:");
    }
  });
});

describe("the whole branch on main, on a real repository", () => {
  const git: GitCall = async (argv, cwd) => {
    const p = Bun.spawnSync(argv, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  it("sees a second commit left outside, locally or only on origin", async () => {
    const root = mkdtempSync(join(tmpdir(), "outside-main-"));
    dirs.push(root);
    const [origin, repo] = [join(root, "origin.git"), join(root, "repo")];
    await git(["git", "init", "-q", "--bare", "-b", "main", origin], root);
    await git(["git", "clone", "-q", origin, repo], root);
    const g = async (...a: string[]) => (await git(["git", ...a], repo)).out.trim();
    const commit = async (m: string) => { await g("commit", "-q", "--allow-empty", "-m", m); return g("rev-parse", "HEAD"); };
    await g("checkout", "-q", "-b", "main");
    await commit("base");
    await g("checkout", "-q", "-b", "topics/x");
    const first = await commit("first piece");
    await g("checkout", "-q", "main");
    await g("merge", "-q", "--no-ff", "topics/x", "-m", "land");
    expect(await commitOutsideMain(git, repo, "topics/x", first, "main")).toBeNull();

    await g("checkout", "-q", "topics/x");
    const second = await commit("second piece");
    expect(await commitOutsideMain(git, repo, "topics/x", first, "main")).toBe(second);

    await g("push", "-q", "origin", "topics/x");
    await g("reset", "-q", "--hard", first);
    expect(await commitOutsideMain(git, repo, "topics/x", first, "main")).toBe(second);
  });

  it("does not count the board's realign merges, and still sees what a merge adds by hand", async () => {
    const root = mkdtempSync(join(tmpdir(), "outside-main-merge-"));
    dirs.push(root);
    const repo = join(root, "repo");
    await git(["git", "init", "-q", "-b", "main", repo], root);
    const g = async (...a: string[]) => (await git(["git", ...a], repo)).out.trim();
    const write = async (file: string, text: string) => {
      writeFileSync(join(repo, file), text);
      await g("add", file);
      await g("commit", "-q", "-m", file);
      return g("rev-parse", "HEAD");
    };
    await write("base.txt", "base");
    await g("checkout", "-q", "-b", "topics/x");
    const work = await write("work.txt", "work");
    await g("checkout", "-q", "main");
    await g("merge", "-q", "--no-ff", "topics/x", "-m", "land");
    // Twice: main moves on and the board brings it into the branch before a land.
    for (const n of ["1", "2"]) {
      await g("checkout", "-q", "main");
      await write(`main${n}.txt`, n);
      await g("checkout", "-q", "topics/x");
      await g("merge", "-q", "--no-ff", "main", "-m", "Riporta main nel ramo prima del land");
    }
    expect(await commitOutsideMain(git, repo, "topics/x", work, "main")).toBeNull();

    // The same merge with a file a hand slipped into it is work of the card.
    writeFileSync(join(repo, "slipped.txt"), "only in the merge");
    await g("add", "slipped.txt");
    await g("commit", "-q", "--amend", "--no-edit");
    expect(await commitOutsideMain(git, repo, "topics/x", work, "main")).toBe(await g("rev-parse", "HEAD"));

    // And so is a conflict resolved inside the merge.
    await g("reset", "-q", "--hard", "HEAD^1");
    await write("same.txt", "branch");
    await g("checkout", "-q", "main");
    await g("merge", "-q", "--no-ff", "topics/x", "-m", "land again");
    await g("checkout", "-q", "topics/x");
    const landed = await write("same.txt", "branch, later");
    await g("checkout", "-q", "main");
    await g("merge", "-q", "--no-ff", "topics/x", "-m", "land later");
    await write("same.txt", "main");
    await g("checkout", "-q", "topics/x");
    await g("merge", "-q", "--no-ff", "main", "-m", "clean realign");
    expect(await commitOutsideMain(git, repo, "topics/x", landed, "main")).toBeNull();
    await write("same.txt", "branch again");
    const unlanded = await g("rev-parse", "HEAD");
    await g("checkout", "-q", "main");
    await write("same.txt", "main again");
    await g("checkout", "-q", "topics/x");
    await g("merge", "-q", "main");
    writeFileSync(join(repo, "same.txt"), "resolved by hand");
    await g("add", "same.txt");
    await g("commit", "-q", "-m", "resolved");
    // Asked from a delivery already on main: only the branch tip, the resolved merge, is in question.
    expect(unlanded).not.toBe(await g("rev-parse", "HEAD"));
    expect(await commitOutsideMain(git, repo, "topics/x", landed, "main")).toBe(await g("rev-parse", "HEAD"));
  });
});

describe("the two bounces the port takes", () => {
  const known = <T>(value: T) => ({ known: true as const, value });
  const facts = (conflicting: boolean, review: "pass" | "reject") =>
    ({ pr: known({ state: "open", conflicting, behind: false }), review: known({ state: review, commit: COMMIT }) }) as never;

  const port = () => {
    const calls: string[] = [];
    const r = rig();
    const effects = createTopicsEffects({
      svc: r.svc, recover: async () => {}, relaunchLand: async () => {}, outsideMain: async () => null, changed: () => {},
      returnConflict: async () => { calls.push("conflict"); return true; },
      bounceRejected: () => { calls.push("rejected"); },
    });
    return { calls, effects, key: { cardId: r.inReview(), step: "bounce" as const, commit: COMMIT, round: 0 } };
  };

  it("sends a conflict to the conflict step and a rejection to the reviewer's door", async () => {
    const { calls, effects, key } = port();
    await effects.perform(key, CONFLICT_BOUNCE_REASON);
    await effects.perform(key, "the review rejected the delivery");
    expect(calls).toEqual(["conflict", "rejected"]);
  });

  it("takes a conflicting card or a rejected one, and leaves a red to the sweep", () => {
    const { effects } = port();
    expect(effects.can!("bounce", facts(true, "pass"))).toBe(true);
    expect(effects.can!("bounce", facts(false, "reject"))).toBe(true);
    expect(effects.can!("bounce", facts(false, "pass"))).toBe(false);
  });
});
