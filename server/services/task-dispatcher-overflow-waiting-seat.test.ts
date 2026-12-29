/**
 * A node's free seat behind runs waiting on something external, and the remote
 * claim the CAS declines (card 4876378e, 26/11: nine cards pinned to a node
 * with free seats never started). Moved out of task-dispatcher-overflow.test.ts,
 * which sits at its check:bloat ceiling, onto the shared harness.
 * @covers KANBAN-76
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harness, PC, PID, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { probeLiveWorktreeAt } from "./live-worktree-probe";

describe("overflow: nodo con posti liberi dietro run in attesa esterna", () => {
  /** A real `in_progress` run on `machineId`, with a run open on the node but stuck on `waiting`. */
  function seedWaitingRun(h: ReturnType<typeof harness>, id: string, machineId: string) {
    const ts = new Date(h.now()).toISOString();
    h.db.run(
      `INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at, dispatch_attempts,
                          machine_id, dispatch_state, node_run_open, in_progress_at)
       VALUES (?, ?, 'in attesa esterna', 'nodo', 'in_progress', ?, ?, 1, ?, 'waiting', 1, ?)`,
      [id, PID, ts, ts, machineId, ts],
    );
  }

  it("4 posti, 3 run in attesa esterna, 9 card in coda: al giro dopo parte almeno una card sul posto libero", async () => {
    const h = harness({ floor: false, pcSlots: 4 });
    for (let i = 0; i < 3; i++) seedWaitingRun(h, `run-attesa-${i}`, PC);
    const queued = Array.from({ length: 9 }, (_, i) => `card-coda-${i}`);
    for (const id of queued) h.seed(id, { machineId: PC });
    await settleTwoRounds(h);

    // The 3 waiting runs hold 3 of 4 seats: one is free, and the pinned queue
    // takes it instead of sitting behind the waiting runs for ever.
    expect(h.created.length).toBeGreaterThan(0);
  });

  it("una card remota rifiutata dal CAS logga 'remote claim declined' UNA volta sola per episodio, non a ogni giro", async () => {
    const h = harness({ floor: false, pcSlots: 4 });
    h.seed("card-rifiutata", { machineId: PC });
    // The CAS itself refuses the claim (its own row guards: `blocked_by`, a
    // deferral still ahead, `scheduled_by`) - which tick's own pre-filters
    // normally mirror, so this forces the same `null` without needing to
    // reproduce the exact TOCTOU race that leaves them briefly out of step.
    const realClaim = h.svc.claim.bind(h.svc);
    h.svc.claim = (args) => (args.taskId === "card-rifiutata" && args.remote ? null : realClaim(args));

    await h.tick();
    await h.tick();
    await h.tick();

    const hits = h.logs.filter((l) => l.includes("remote claim declined") && l.includes("card-rifiutata"));
    expect(hits.length).toBe(1);

    // The reason goes on the card too, once per episode, not once per tick.
    const notes = h.svc.get("card-rifiutata")!.comments.filter((c) => c.content.includes("In coda sul nodo"));
    expect(notes.length).toBe(1);
    expect(notes[0].content).toContain("si risolve da solo al giro dopo");
  });
});

describe("overflow: card in ripresa ferma (card ed860700)", () => {
  const prior = process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES;
  afterEach(() => { if (prior === undefined) delete process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES; else process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES = prior; });

  /** An `in_progress` card bound to a topic with no live turn: what a resume finds. */
  function seedResume(h: ReturnType<typeof harness>, id: string, extra: { stayLocal?: boolean; requires?: readonly string[]; claudeTaskId?: string; uncommitted?: number; priorBranch?: string | null; deliveryBranch?: string } = {}) {
    const ts = new Date(h.now()).toISOString();
    h.db.run("INSERT OR IGNORE INTO topics (id) VALUES (?)", [`topic-${id}`]);
    h.db.run(
      `INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at, dispatch_attempts, stay_local,
                          assigned_topic_id, prior_branch, claude_task_id, prior_uncommitted_files, in_progress_at, delivery_branch)
       VALUES (?, ?, 'in ripresa', ?, 'in_progress', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      [id, PID, "lavoro da riprendere", ts, ts, extra.stayLocal ? 1 : 0, `topic-${id}`, extra.priorBranch === undefined ? "topics/prior-lavoro" : extra.priorBranch, extra.claudeTaskId ?? null, extra.uncommitted ?? 0, ts, extra.deliveryBranch ?? null],
    );
    if (extra.requires) h.svc.update({ taskId: id, actor: "human", by: "owner", patch: { requires: [...extra.requires] } });
  }
  /** Resume once to start the clock, wait past the release window, resume again. */
  async function resumeTwice(h: ReturnType<typeof harness>, id: string) {
    await h.dispatcher.resume(id, "continua");
    h.advance(11 * 60_000);
    // The first attempts past the window start the origin lookup and the branch push, a later one reads their answers.
    for (let n = 0; n < 3; n++) {
      await h.dispatcher.resume(id, "continua");
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
  }

  it("(a) a resume held by the memory floor for more than the release window moves to the PC, from its pushed branch", async () => {
    const h = harness({ pcSlots: 4 });
    await h.tick(); // origin lookup
    seedResume(h, "ripresa-ferma");
    await resumeTwice(h, "ripresa-ferma");
    expect(h.task("ripresa-ferma").machineId).toBe(PC);
    expect(h.pushed).toContain("topics/prior-lavoro");
    expect(h.turns).toHaveLength(0);
  });

  it("(a) before the release window the resume keeps waiting here", async () => {
    const h = harness({ pcSlots: 4 });
    await h.tick();
    seedResume(h, "ripresa-fresca");
    await h.dispatcher.resume("ripresa-fresca", "continua");
    h.advance(2 * 60_000);
    await h.dispatcher.resume("ripresa-fresca", "continua");
    expect(h.task("ripresa-fresca").machineId).toBeNull();
  });

  for (const [name, extra] of [
    ["stay_local", { stayLocal: true }],
    ["os:macos", { requires: ["os:macos"] }],
    ["uncommitted files", { uncommitted: 3 }],
  ] as const) {
    it(`(b) a held resume with ${name} stays on the Mac`, async () => {
      const h = harness({ pcSlots: 4, localCaps: { os: "macos", tools: ["git"], secrets: [] }, pcCaps: { os: "windows", tools: ["git"], secrets: [] } });
      await h.tick();
      seedResume(h, "ripresa-mac", extra);
      await resumeTwice(h, "ripresa-mac");
      expect(h.task("ripresa-mac").machineId).toBeNull();
      expect(h.task("ripresa-mac").status).toBe("in_progress");
      expect(h.created).toHaveLength(0);
    });
  }

  it("(b) a held resume whose live worktree has uncommitted files stays on the Mac", async () => {
    const h = harness({ pcSlots: 4, liveWorktree: () => ({ dirty: true, branch: "topics/prior-lavoro" }) });
    await h.tick();
    seedResume(h, "ripresa-sporca");
    await resumeTwice(h, "ripresa-sporca");
    expect(h.task("ripresa-sporca").machineId).toBeNull();
    expect(h.task("ripresa-sporca").status).toBe("in_progress");
    expect(h.pushed).toHaveLength(0);
  });

  it("(b) a held resume whose live worktree cannot be read stays on the Mac", async () => {
    const h = harness({ pcSlots: 4, liveWorktree: () => ({ dirty: null, branch: null }) });
    await h.tick();
    seedResume(h, "ripresa-muta");
    await resumeTwice(h, "ripresa-muta");
    expect(h.task("ripresa-muta").machineId).toBeNull();
  });

  it("a card whose claude_task_id is an idempotency key (topics-check:) is not a live local session: it moves", async () => {
    const h = harness({ pcSlots: 4 });
    await h.tick();
    seedResume(h, "ripresa-chiave", { claudeTaskId: "topics-check:abc123" });
    await resumeTwice(h, "ripresa-chiave");
    expect(h.task("ripresa-chiave").machineId).toBe(PC);
  });

  it("the node starts from the branch of the LIVE worktree, saved as prior_branch, not from the stale recorded one", async () => {
    const h = harness({ pcSlots: 4, liveWorktree: () => ({ dirty: false, branch: "topics/live-tip" }) });
    await h.tick();
    seedResume(h, "ripresa-ramo-vivo"); // prior_branch is the stale recorded one, the worktree is on topics/live-tip
    await resumeTwice(h, "ripresa-ramo-vivo");
    expect(h.pushed).toContain("topics/live-tip");
    expect(h.pushed).not.toContain("topics/prior-lavoro");
    expect(h.task("ripresa-ramo-vivo").machineId).toBe(PC);
    expect(h.db.query("SELECT prior_branch FROM tasks WHERE id = ?").get("ripresa-ramo-vivo")).toEqual({ prior_branch: "topics/live-tip" });
  });

  it("a held resume with no branch to carry stays on the Mac", async () => {
    const h = harness({ pcSlots: 4 });
    await h.tick();
    seedResume(h, "ripresa-senza-ramo", { priorBranch: null });
    await resumeTwice(h, "ripresa-senza-ramo");
    expect(h.task("ripresa-senza-ramo").machineId).toBeNull();
    expect(h.task("ripresa-senza-ramo").status).toBe("in_progress");
  });

  it("the move is atomic: when the service refuses it, the card is still in progress on its topic", async () => {
    const h = harness({ pcSlots: 4 });
    await h.tick();
    seedResume(h, "ripresa-rifiutata");
    // A person pinned the card to another machine meanwhile: the compare-and-set does not apply.
    h.db.run("UPDATE tasks SET machine_id = ? WHERE id = 'ripresa-rifiutata'", [PC]);
    await resumeTwice(h, "ripresa-rifiutata");
    const row = h.db.query("SELECT status, assigned_topic_id, machine_id FROM tasks WHERE id = ?").get("ripresa-rifiutata");
    expect(row).toEqual({ status: "in_progress", assigned_topic_id: "topic-ripresa-rifiutata", machine_id: PC });
  });

  it("the node reads delivery_branch before prior_branch: the move clears it, so the node starts from the live branch", async () => {
    const h = harness({ pcSlots: 4, liveWorktree: () => ({ dirty: false, branch: "topics/yielding-barnacle" }) });
    await h.tick();
    seedResume(h, "ripresa-consegna-altrove", { deliveryBranch: "topics/bashful-dragon" });
    await resumeTwice(h, "ripresa-consegna-altrove");
    expect(h.db.query("SELECT delivery_branch, prior_branch, machine_id FROM tasks WHERE id = ?").get("ripresa-consegna-altrove"))
      .toEqual({ delivery_branch: null, prior_branch: "topics/yielding-barnacle", machine_id: PC });
    await h.tick();
    expect(h.bodies.at(-1)?.baseBranch).toBe("topics/yielding-barnacle");
  });

  it("the move is atomic when the service refuses AFTER the eligibility check accepted", async () => {
    const h = harness({ pcSlots: 4 });
    await h.tick();
    seedResume(h, "ripresa-corsa", { deliveryBranch: "topics/bashful-dragon" });
    const cols = "status, assigned_topic_id, assigned_agent_id, machine_id, overflowed_at, prior_branch, delivery_branch";
    const before = h.db.query(`SELECT ${cols} FROM tasks WHERE id = ?`).get("ripresa-corsa");
    // The card is eligible (stay_local 0, no pin) and the branch is pushed; the row guard then refuses it
    // (a node run id appeared between the check and the write).
    const real = h.svc.overflowToMachine.bind(h.svc);
    let asked = 0;
    h.svc.overflowToMachine = (args) => {
      asked += 1;
      h.db.run("UPDATE tasks SET claude_task_id = 'node-run:late' WHERE id = ?", [args.taskId]);
      return real(args);
    };
    await resumeTwice(h, "ripresa-corsa");
    expect(asked).toBeGreaterThan(0);
    expect(h.pushed.length).toBeGreaterThan(0); // eligibility and branch both passed: the refusal is the service's
    expect(h.db.query(`SELECT ${cols} FROM tasks WHERE id = ?`).get("ripresa-corsa")).toEqual(before);
  });

  // @covers LOOP-SPAWN-01
  it("a resume held for long reads its worktree once a minute, not at every retry, and never leaves on an old reading", async () => {
    let probes = 0;
    let dirty = false;
    const o = { pcSlots: 0, cloudOnline: false, liveWorktree: () => { probes += 1; return { dirty, branch: "topics/prior-lavoro" }; } };
    const h = harness(o);
    await h.tick();
    seedResume(h, "ripresa-lunga");
    await resumeTwice(h, "ripresa-lunga");
    probes = 0;
    // Two minutes of retries every five seconds, with no seat anywhere.
    for (let n = 0; n < 24; n++) {
      h.advance(5_000);
      await h.dispatcher.resume("ripresa-lunga", "continua");
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    expect(probes).toBeGreaterThan(0);
    expect(probes).toBeLessThanOrEqual(3);
    expect(h.task("ripresa-lunga").machineId).toBeNull();
    // A file is written after the last clean reading, then a seat appears.
    dirty = true;
    o.pcSlots = 4;
    for (let n = 0; n < 4; n++) {
      h.advance(5_000);
      await h.dispatcher.resume("ripresa-lunga", "continua");
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    expect(h.task("ripresa-lunga").machineId).toBeNull();
  });

  it("a second resume starts the local turn while the first probes the worktree: the first does not move the card", async () => {
    let h: ReturnType<typeof harness> | null = null;
    let probes = 0;
    const o: NonNullable<Parameters<typeof harness>[0]> = {
      pcSlots: 4,
      // The window is the second probe, the one of the attempt that moves the card (its branch is on origin by then):
      // the hold clears and a second resume takes the local seat.
      liveWorktree: () => {
        probes += 1;
        if (probes === 2) { o.floor = false; void h!.dispatcher.resume("ripresa-doppia", "di nuovo"); }
        return { dirty: false, branch: null };
      },
    };
    h = harness(o);
    await h.tick();
    seedResume(h, "ripresa-doppia");
    await resumeTwice(h, "ripresa-doppia");
    expect(probes).toBe(2);
    expect(h.turns).toHaveLength(1);
    expect(h.task("ripresa-doppia").machineId).toBeNull();
    expect(h.task("ripresa-doppia").status).toBe("in_progress");
    expect(h.db.query("SELECT assigned_topic_id FROM tasks WHERE id = 'ripresa-doppia'").get()).toEqual({ assigned_topic_id: "topic-ripresa-doppia" });
  });

  describe("the real worktree probe (boot producer)", () => {
    const dirs: string[] = [];
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
    it("a folder without .git reads dirty:null, never clean", async () => {
      const dir = mkdtempSync(join(tmpdir(), "no-git-"));
      dirs.push(dir);
      mkdirSync(join(dir, "src"));
      expect(await probeLiveWorktreeAt(dir)).toEqual({ dirty: null, branch: null });
    });
    it("a broken gitdir pointer reads dirty:null", async () => {
      const dir = mkdtempSync(join(tmpdir(), "broken-git-"));
      dirs.push(dir);
      await Bun.write(join(dir, ".git"), `gitdir: ${join(dir, "gone", "worktrees", "x")}\n`);
      expect((await probeLiveWorktreeAt(dir)).dirty).toBeNull();
    });
    it("a held resume whose worktree folder has no .git stays on the Mac (producer wired into the dispatcher)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "no-git-"));
      dirs.push(dir);
      const h = harness({ pcSlots: 4, liveWorktree: async () => probeLiveWorktreeAt(dir) });
      await h.tick();
      seedResume(h, "ripresa-senza-git");
      await resumeTwice(h, "ripresa-senza-git");
      expect(h.task("ripresa-senza-git").machineId).toBeNull();
      expect(h.task("ripresa-senza-git").status).toBe("in_progress");
      expect(h.pushed).toHaveLength(0);
    });
  });

  it("(c) two runs on a node with a cap of 2 do not hold the local resume", async () => {
    const h = harness({ floor: false, pcSlots: 4 });
    h.svc.setGlobalCap({ auto: false, max: 2 });
    h.seed("su-nodo-1", { machineId: PC });
    h.seed("su-nodo-2", { machineId: PC });
    await settleTwoRounds(h);
    expect(h.created).toHaveLength(2);
    seedResume(h, "ripresa-locale", { stayLocal: true });
    void h.dispatcher.resume("ripresa-locale", "continua");
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(h.turns).toHaveLength(1);
  });
});
