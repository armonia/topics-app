/**
 * The reconciler beside today's code, on the real schema and the real task
 * service: what it reads, what it records, and that it writes on no card.
 * @covers KANBAN-RECON-01
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import { createReconcilerPass } from "../../server/services/reconciler/pass";
import { createLedger } from "../../server/services/reconciler/ledger";
import { IDLE_GRACE_MS } from "../../server/services/reconciler/compare";
import { createTopicsFacts, type TopicsFactsDeps } from "../../server/services/reconciler-topics-facts";
import { createTaskService } from "../../server/services/tasks";

const COMMIT = "c".repeat(40);

function rig() {
  const db = new Database(":memory:");
  runMigrations(db, join(import.meta.dir, "../.."));
  const svc = createTaskService(db);
  const ledger = createLedger(db);
  const clock = { now: Date.now() };
  const git = { onMain: false as boolean | null, gh: { code: 0, out: "[]", err: "" }, commands: [] as string[] };
  let reads = 0;
  const deps: TopicsFactsDeps = {
    svc,
    reviewRequired: () => false,
    turnAlive: () => false,
    machineBlock: () => null,
    quotaSpentUntil: () => null,
    landPending: () => false,
    repoOf: async () => "/repo",
    branchExists: async () => true,
    onMain: async () => git.onMain,
    outsideMain: async () => null,
    run: async (argv) => {
      git.commands.push(argv.join(" "));
      return argv[0] === "gh" ? git.gh : { code: 0, out: "git@github.com:o/r.git\n", err: "" };
    },
  };
  const facts = createTopicsFacts(deps);
  const run = createReconcilerPass({
    ledger,
    facts: { openCards: (p) => { reads += 1; return facts.openCards(p); }, read: facts.read },
    isActive: () => true,
    now: () => clock.now,
  });
  /** Everything outside the reconciler's own tables that a write could touch. */
  const cards = () => JSON.stringify([db.query("SELECT * FROM tasks ORDER BY id").all(), db.query("SELECT * FROM task_comments ORDER BY id").all()]);
  const inReview = () => {
    const t = svc.create({ projectId: "p", text: "a card" });
    db.run("UPDATE tasks SET status = 'review', delivery_commit = ?, delivery_branch = 'topics/x' WHERE id = ?", [COMMIT, t.id]);
    return t.id;
  };
  return { db, svc, ledger, clock, git, run, cards, inReview, reads: () => reads };
}

describe("switched off (the default)", () => {
  it("reads no card and writes nothing", async () => {
    const r = rig();
    r.inReview();
    const before = r.db.query("SELECT total_changes() AS n").get();
    await r.run();
    expect(r.ledger.modeOf("p")).toBe("off");
    expect(r.reads()).toBe(0);
    expect(r.git.commands).toEqual([]);
    expect(r.db.query("SELECT total_changes() AS n").get()).toEqual(before);
  });
});

describe("read only", () => {
  it("decides, records its reason, and leaves every card as it was", async () => {
    const r = rig();
    const review = r.inReview();
    const todo = r.svc.create({ projectId: "p", text: "another", status: "todo" }).id;
    r.ledger.setMode("p", "shadow", r.clock.now);
    const before = r.cards();
    await r.run();
    expect(r.cards()).toBe(before);
    // No declared bar, no approval switch: the green card waits for a person.
    expect(r.ledger.card(review)!.decision).toMatchObject({ kind: "person", reason: "waiting for a person to approve the merge" });
    expect(r.ledger.card(todo)!.decision).toMatchObject({ kind: "wait", reason: "dispatch is off or paused for this board" });
    expect(r.db.query("SELECT COUNT(*) AS n FROM reconciler_actions").get()).toEqual({ n: 0 });
  });

  it("GitHub not answering: a reason and a time, on its own table", async () => {
    const r = rig();
    const id = r.inReview();
    r.git.gh = { code: 1, out: "", err: "timeout" };
    r.ledger.setMode("p", "shadow", r.clock.now);
    const before = r.cards();
    await r.run();
    const d = r.ledger.card(id)!.decision;
    expect(d).toMatchObject({ kind: "wait", reason: "cannot read GitHub: GitHub did not answer" });
    expect(d.kind === "wait" && d.resumeAt > r.clock.now).toBe(true);
    expect(r.cards()).toBe(before);
  });

  it("records what today's code did instead", async () => {
    const r = rig();
    const id = r.inReview();
    r.ledger.setMode("p", "shadow", r.clock.now);
    await r.run();
    // Today's code sends the card back while the reconciler would have asked a person.
    r.db.run("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working' WHERE id = ?", [id]);
    r.clock.now += 60_000;
    await r.run();
    expect(r.ledger.divergences("p")).toMatchObject([{ cardId: id, kind: "today_acted", mine: "person", today: "bounce" }]);
  });

  it("records a step nobody takes, once, after today's slowest sweep had its turn", async () => {
    const r = rig();
    const id = r.inReview();
    r.git.onMain = true;
    r.ledger.setMode("p", "shadow", r.clock.now);
    await r.run();
    r.clock.now += 60_000;
    await r.run();
    expect(r.ledger.divergences("p")).toEqual([]);
    r.clock.now += IDLE_GRACE_MS;
    await r.run();
    await r.run();
    expect(r.ledger.divergences("p")).toMatchObject([{ cardId: id, kind: "today_idle", mine: "close", today: "nothing" }]);
  });

  it("a card that today's code closes leaves no snapshot behind", async () => {
    const r = rig();
    const id = r.inReview();
    r.git.onMain = true;
    r.ledger.setMode("p", "shadow", r.clock.now);
    await r.run();
    r.db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [id]);
    await r.run();
    expect(r.ledger.card(id)).toBeNull();
    expect(r.ledger.divergences("p")).toEqual([]);
  });

  it("asks git and GitHub only, and only to read", async () => {
    const r = rig();
    r.inReview();
    r.ledger.setMode("p", "shadow", r.clock.now);
    await r.run();
    expect(r.git.commands).toEqual([
      "git remote get-url origin",
      "gh pr list --head topics/x --state all --json state,mergeable,mergeStateStatus,headRefOid --limit 10",
    ]);
  });
});
