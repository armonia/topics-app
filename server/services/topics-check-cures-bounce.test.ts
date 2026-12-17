/**
 * The cures of the self-check, second part: a bouncing card, a hung node behind its breaker,
 * and what a restart forgets.
 *
 * @covers CHECK-03
 */
import { describe, expect, test } from "bun:test";
import { createCures } from "./topics-check-cures";
import { createWakeBreaker, WAKE_FAIL_THRESHOLD } from "./wake-breaker";
import { setup, stuck, sample, ON_BOARD, OFF, bounces, DAY, T, clock } from "./topics-check-cures.fixture";

describe("a bounce", () => {
  test("a pin a person chose is not touched", () => {
    const h = setup(); h.card("p", "m1", "todo", 0, false);
    h.cures.run(sample([], bounces("p")), T, OFF);
    expect(h.db.query("SELECT machine_id, stay_local FROM tasks WHERE id = 'p'").get()).toEqual({ machine_id: "m1", stay_local: 0 });
    expect(h.emitted).toEqual([]);
  });
  /** Two nodes, n1 (m1) and n2 (m2), and the dispatcher's reassign notes on the card's thread, oldest first. */
  const pingPong = (h: ReturnType<typeof setup>, id: string, targets: string[]) => {
    for (const [id, name] of [["m1", "n1"], ["m2", "n2"]]) {
      h.db.query("INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, last_heartbeat_at, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, 'x', 'x', 'x', 'x', 'x', 'x', 'x')").run(id!, name!, `${name}.local`);
    }
    const moves = targets.map((to, i) => {
      const at = clock.at - (targets.length - 1 - i) * 60_000;
      const from = to === "n1" ? "n2" : "n1";
      h.db.query("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'system', ?, 'service', ?)")
        .run(`${id}-mv${i}`, id, `Spostata da ${from} a ${to}: quella macchina non può accendersi o non prende più card, e la card sarebbe rimasta in coda senza fine.`, new Date(at).toISOString());
      return { id, at, to, silent: false };
    });
    return moves;
  };
  test("a card the dispatcher's reassignment put on its node (no overflowed_at) is pinned here", () => {
    // `reassignFromForbidden` moves with a plain machineId patch, which clears overflowed_at: the card read as a
    // person's pin and ping-ponged between two nodes, opening an investigation every time (card 4d798b0b).
    const h = setup(); h.card("r", "m2", "todo", 0, false);
    const moves = pingPong(h, "r", ["n1", "n2", "n1", "n2"]);
    expect(h.cures.run(sample([], moves), T, ON_BOARD)).toEqual([{ key: "bounce:r", outcome: "cured" }]);
    expect(h.db.query("SELECT machine_id, stay_local FROM tasks WHERE id = 'r'").get()).toEqual({ machine_id: null, stay_local: 1 });
    expect(h.opened()).toHaveLength(0);
  });
  test("a card that bounced again after the sample was taken is still pinned here, not investigated", () => {
    // The sample is up to a round old: its last move names n1, but the dispatcher has since sent the card back to
    // n2. Judging the pin from the sample made it a person's and opened the investigation again (card 4d798b0b).
    const h = setup(); h.card("r", "m2", "todo", 0, false);
    const moves = pingPong(h, "r", ["n2", "n1", "n2", "n1", "n2"]);
    expect(h.cures.run(sample([], moves.slice(0, 4)), T, ON_BOARD)).toEqual([{ key: "bounce:r", outcome: "cured" }]);
    expect(h.db.query("SELECT machine_id, stay_local FROM tasks WHERE id = 'r'").get()).toEqual({ machine_id: null, stay_local: 1 });
    expect(h.opened()).toHaveLength(0);
  });
  test("a person's pin on a machine the last move did not choose is still not touched", () => {
    // The system's last move sent the card to n2; a person then chose n1 by hand.
    const h = setup(); h.card("p", "m1", "todo", 0, false);
    const moves = pingPong(h, "p", ["n1", "n2", "n1", "n2"]);
    h.cures.run(sample([], moves), T, OFF);
    expect(h.db.query("SELECT machine_id, stay_local FROM tasks WHERE id = 'p'").get()).toEqual({ machine_id: "m1", stay_local: 0 });
  });
  test("a card already held here is neither updated nor written on", () => {
    const h = setup(); h.card("l", null);
    h.db.run("UPDATE tasks SET stay_local = 1 WHERE id = 'l'");
    expect(h.cures.run(sample([], bounces("l")), T, OFF)).toEqual([{ key: "bounce:l", outcome: "off" }]);
    expect(h.emitted).toEqual([]);
    expect(h.lines("l")).toEqual([]);
  });
  test("no new move since the cure: nothing more is asked of it", () => {
    const h = setup(); h.card("b", "m1");
    const moves = bounces("b");
    expect(h.cures.run(sample([], moves), T, ON_BOARD)[0]!.outcome).toBe("cured");
    clock.at += 5 * 60_000;
    expect(h.cures.run(sample([], moves), T, ON_BOARD)).toEqual([]);
    expect(h.opened()).toHaveLength(0);
  });
  test("new moves after the cure: the cure did not work, so it is investigated", () => {
    const h = setup(); h.card("b", "m1");
    h.cures.run(sample([], bounces("b")), T, ON_BOARD);
    clock.at += 5 * 60_000;
    expect(h.cures.run(sample([], bounces("b", clock.at)), T, ON_BOARD)[0]!.outcome).toBe("investigated");
  });
  /** The investigation card of `key`, already open on the board (opened yesterday, being worked on). */
  const openInvestigation = (h: ReturnType<typeof setup>, key: string) =>
    h.db.query("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, claude_task_id) VALUES ('inv-card', 'inv', 't', 'in_progress', ?, 'x', ?)")
      .run(new Date(clock.at - DAY).toISOString(), `topics-check:${new Date(clock.at - DAY).toISOString().slice(0, 10)}:${key}`);
  test("a bounce whose investigation card is open is still cured: the open card never blocks the cure", () => {
    // The cure was skipped while its own investigation card was open, so the card kept bouncing and the
    // investigation stayed red whatever fix it delivered (card 4d798b0b).
    const h = setup(); h.card("r", "m2", "todo", 0, false);
    openInvestigation(h, "bounce:r");
    const moves = pingPong(h, "r", ["n1", "n2", "n1", "n2"]);
    expect(h.cures.run(sample([], moves), T, ON_BOARD)).toEqual([{ key: "bounce:r", outcome: "cured" }]);
    expect(h.db.query("SELECT machine_id, stay_local FROM tasks WHERE id = 'r'").get()).toEqual({ machine_id: null, stay_local: 1 });
    expect(h.opened()).toHaveLength(1);
    clock.at += 5 * 60_000;
    expect(h.cures.run(sample([], moves), T, ON_BOARD)).toEqual([]);
  });
  test("with its investigation card open, a cure that does not clear the red is tried once, then waits on the card", () => {
    const h = setup(); h.card("a", "m1");
    openInvestigation(h, "offline:a");
    const s = sample([stuck("a", "offline")]);
    expect([1, 2, 3].map(() => h.cures.run(s, T, ON_BOARD)[0]!.outcome)).toEqual(["cured", "skipped", "skipped"]);
    expect(h.reassigned).toEqual(["a"]);
    expect(h.opened()).toHaveLength(1);
  });
  test("with its investigation card open, a cause the cure cannot clear only waits: no move, no second card", () => {
    const h = setup(); h.card("p", "m1", "todo", 0, false);
    openInvestigation(h, "bounce:p");
    expect(h.cures.run(sample([], bounces("p")), T, ON_BOARD)).toEqual([{ key: "bounce:p", outcome: "skipped" }]);
    expect(h.db.query("SELECT machine_id, stay_local FROM tasks WHERE id = 'p'").get()).toEqual({ machine_id: "m1", stay_local: 0 });
    expect(h.opened()).toHaveLength(1);
  });
});

describe("a hung node waits behind its open breaker", () => {
  test("a breaker that is open is a wait, never an investigation, however many cards and rounds", () => {
    const h = setup(); h.card("h1", "m1"); h.card("h2", "m1"); h.card("h3", "m1");
    const s = sample([stuck("h1", "hung-node"), stuck("h2", "hung-node"), stuck("h3", "hung-node")]);
    expect(h.cures.run(s, T, ON_BOARD)[0]!.outcome).toBe("cured");
    expect(h.cures.run(s, T, ON_BOARD)[0]!.outcome).toBe("skipped");
    expect(h.opened()).toHaveLength(0);
  });
  test("three rounds with the board off: failure() is called WAKE_FAIL_THRESHOLD times, no more", () => {
    const h = setup(); h.card("h", "m1");
    const breaker = createWakeBreaker("t", () => clock.at);
    const spy: string[] = [];
    const counted = { failure: (id: string) => { spy.push(id); breaker.failure(id); }, isOpen: (id: string) => breaker.isOpen(id) };
    const counting = createCures({ db: h.db, svc: h.svc, now: () => clock.at, emit: () => {}, reassign: () => false, breaker: counted });
    counting.run(sample([stuck("h", "hung-node")]), T, OFF);
    expect(breaker.isOpen("m1")).toBe(true);
    for (let i = 0; i < 2; i++) counting.run(sample([stuck("h", "hung-node")]), T, OFF);
    expect(spy).toHaveLength(WAKE_FAIL_THRESHOLD);
    expect(breaker.isOpen("m1")).toBe(true);
  });
  test("a breaker already open before the first round: no failure call, no line, not cured", () => {
    const h = setup(); h.card("h", "m1");
    const failures: string[] = [];
    const cures = createCures({ db: h.db, svc: h.svc, now: () => clock.at, emit: () => {}, reassign: () => false, breaker: { failure: (id) => failures.push(id), isOpen: () => true } });
    expect(cures.run(sample([stuck("h", "hung-node")]), T, ON_BOARD)[0]!.outcome).not.toBe("cured");
    expect(failures).toEqual([]);
    expect(h.lines("h")).toEqual([]);
    expect(h.opened()).toHaveLength(0);
  });
});

describe("a restart forgets the memory, not the cards", () => {
  test("three starts on one database open one card and write one line", () => {
    const h = setup(); h.card("m");
    const start = () => createCures({ db: h.db, svc: h.svc, now: () => clock.at, emit: () => {}, reassign: () => false });
    // Past the 10 s dedupe of a comment: only the database search keeps the second start from opening again.
    const outcomes = [start(), start(), start()].map((c) => { clock.at += 15_000; return c.run(sample([stuck("m", "memory")]), T, { boardId: "inv", perDay: 1 })[0]!.outcome; });
    expect(outcomes).toEqual(["investigated", "skipped", "skipped"]);
    expect(h.opened()).toHaveLength(1);
    expect(h.lines("m").filter((l) => l.includes("Indagine aperta"))).toHaveLength(1);
    expect(h.lines("m").some((l) => l.includes("Tetto"))).toBe(false);
  });
  test("the cap leaves no line on the card across restarts", () => {
    const h = setup(); h.card("1"); h.card("2");
    const start = () => createCures({ db: h.db, svc: h.svc, now: () => clock.at, emit: () => {}, reassign: () => false });
    const s = sample([stuck("1", "memory"), stuck("2", "resources")]);
    for (const c of [start(), start(), start()]) { clock.at += 15_000; c.run(s, T, { boardId: "inv", perDay: 1 }); }
    expect(h.lines("2").filter((l) => l.includes("Tetto"))).toHaveLength(0);
    h.db.run("UPDATE tasks SET status = 'done' WHERE claude_task_id LIKE 'topics-check:%'");
    clock.at += DAY;
    start().run(s, T, { boardId: "inv", perDay: 1 });
    expect(h.lines("2").filter((l) => l.includes("Tetto"))).toHaveLength(0);
  });
  test("a bounce cured by one instance is not convicted by the next one on the same database", () => {
    const h = setup(); h.card("b", "m1");
    const moves = bounces("b");
    const start = () => createCures({ db: h.db, svc: h.svc, now: () => clock.at, emit: () => {}, reassign: () => false });
    expect(start().run(sample([], moves), T, ON_BOARD)[0]!.outcome).toBe("cured");
    clock.at += 5 * 60_000;
    expect(start().run(sample([], moves), T, ON_BOARD)).toEqual([]);
    expect(h.opened()).toHaveLength(0);
    expect(h.lines("b").some((l) => l.includes("Indagine aperta"))).toBe(false);
  });
  test("a problem that lasts is one card across restarts on two days, while that card is open", () => {
    const h = setup(); h.card("m");
    const start = () => createCures({ db: h.db, svc: h.svc, now: () => clock.at, emit: () => {}, reassign: () => false });
    const s = () => sample([stuck("m", "memory")]);
    expect(start().run(s(), T, ON_BOARD)[0]!.outcome).toBe("investigated");
    clock.at += DAY;
    expect(start().run(s(), T, ON_BOARD)[0]!.outcome).toBe("skipped");
    clock.at += DAY;
    expect(start().run(s(), T, ON_BOARD)[0]!.outcome).toBe("skipped");
    expect(h.opened()).toHaveLength(1);
  });
});
