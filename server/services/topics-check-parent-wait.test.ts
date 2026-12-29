/**
 * The daily check and a parent that waits on purpose: a declared wait that has
 * not expired is no idle parent, an expired one is again, and one parent gets
 * one investigation card however many steps wait under it.
 *
 * @covers KANBAN-PARENT-WAIT-01
 */
import { describe, expect, test } from "bun:test";
import { sampleTopics } from "./topics-check";
import { setup, ON_BOARD, T, clock } from "./topics-check-cures.fixture";

const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A queued parent `p` with `kids` steps in todo for five hours, the auto dispatcher on. */
function bench(kids: string[] = ["s"]) {
  const h = setup();
  h.db.run("UPDATE app_settings SET auto_dispatch = 1");
  h.card("p");
  for (const id of kids) h.card(id);
  h.db.query("UPDATE tasks SET created_at = ?, updated_at = ?, project_id = 'work'").run(iso(clock.at - 5 * H), iso(clock.at - 5 * H));
  for (const id of kids) h.db.query("UPDATE tasks SET parent_task_id = 'p' WHERE id = ?").run(id);
  const set = (columns: Record<string, string | number | null>) => {
    for (const [k, v] of Object.entries(columns)) h.db.query(`UPDATE tasks SET ${k} = ? WHERE id = 'p'`).run(v);
  };
  const say = (content: string) => h.db.query("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES ('w', 'p', 'agent', ?, ?)").run(content, iso(clock.at - H));
  /** One round: what the sample calls idle, then the cures on it. */
  const round = () => {
    const taken = sampleTopics(h.db, clock.at, T, "here");
    const idle = taken.stuck.filter((c) => c.cause === "parent-idle").map((c) => c.id).sort();
    h.cures.run(taken, T, ON_BOARD);
    const { n } = h.db.query("SELECT COUNT(*) AS n FROM tasks WHERE fingerprint LIKE 'topics-check:parent-idle:%'").get() as { n: number };
    return { idle, cards: n };
  };
  return { ...h, set, say, round };
}

const later = () => iso(clock.at + 48 * H);
const earlier = () => iso(clock.at - H);

describe("a parent in a declared wait that has not expired", () => {
  test.each([
    ["a dated wait", (b: ReturnType<typeof bench>) => b.set({ wait_reason: "a six-day measure", dispatch_deferred_until: later() })],
    ["an inherited red, which has no date", (b: ReturnType<typeof bench>) => b.set({ wait_reason: "rosso ereditato da main: unit-ci" })], // allow-italian: the reason the board writes
    ["an open blocker", (b: ReturnType<typeof bench>) => { b.card("merge", null, "review"); b.set({ blocked_by_task_id: "merge" }); }],
    ["a held work clock", (b: ReturnType<typeof bench>) => b.set({ work_held_at: earlier(), work_hold_reason: "load" })],
  ])("%s: its steps are not idle and no card opens", (_name, declare) => {
    const b = bench(); declare(b);
    expect(b.round()).toEqual({ idle: [], cards: 0 });
  });
});

describe("a wait that is over", () => {
  test("an expired date wins over the waiting chip and the note it left: idle again, one card", () => {
    const b = bench();
    b.set({ wait_reason: "a six-day measure", dispatch_deferred_until: earlier(), dispatch_state: "waiting" });
    b.say("In attesa: a six-day measure"); // allow-italian: the wait note the board writes
    expect(b.round()).toEqual({ idle: ["s"], cards: 1 });
    expect(b.round()).toEqual({ idle: ["s"], cards: 1 });
  });
  test("a reason with no window is what a turn that restarted leaves behind", () => {
    const b = bench(); b.set({ wait_reason: "the CI run" });
    b.say("In attesa: the CI run"); // allow-italian: the wait note the board writes
    expect(b.round()).toEqual({ idle: ["s"], cards: 1 });
  });
  test.each(["done", "archived"])("a %s blocker holds nothing", (how) => {
    const b = bench(); b.card("merge", null, "done");
    if (how === "archived") b.db.run("UPDATE tasks SET status = 'review', archived = 1 WHERE id = 'merge'");
    b.set({ blocked_by_task_id: "merge" });
    expect(b.round()).toEqual({ idle: ["s"], cards: 1 });
  });
});

describe("one parent, one card", () => {
  test("two steps of the same idle parent open one investigation card, also on the next round", () => {
    const b = bench(["s1", "s2"]);
    expect(b.round()).toEqual({ idle: ["s1", "s2"], cards: 1 });
    expect(b.round()).toEqual({ idle: ["s1", "s2"], cards: 1 });
    expect(b.db.query("SELECT fingerprint FROM tasks WHERE fingerprint LIKE 'topics-check:parent-idle:%'").all()).toEqual([{ fingerprint: "topics-check:parent-idle:p" }]);
  });
  test("each step still gets its own cure once the parent has left the work", () => {
    const b = bench(["s1", "s2"]); b.set({ status: "review" });
    b.round();
    expect(b.db.query("SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id = 'p'").get()).toEqual({ n: 0 });
    expect(b.db.query("SELECT COUNT(*) AS n FROM tasks WHERE fingerprint LIKE 'topics-check:parent-idle:%'").get()).toEqual({ n: 0 });
  });
});
