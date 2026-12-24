/**
 * @covers KANBAN-PLAN-FORECAST-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { freshDb } from "../routes/tasks-test-support";
import { PLAN_HIERARCHY_DDL } from "../db/test-schema";
import type { PlanForecast } from "../../shared/plan-forecast";
import { createArea, createMilestone, linkTask } from "./plan";
import { saveBigCard } from "./plan-big-card";
import { createPlanForecaster } from "./plan-forecast";

const HOUR = 3_600_000;
const NOW = new Date(2026, 5, 20, 12).getTime();
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();

let db: Database;
let now: number;
let pushed: PlanForecast[];

beforeEach(() => {
  db = freshDb();
  db.run(PLAN_HIERARCHY_DDL);
  now = NOW;
  pushed = [];
});

const forecaster = () => createPlanForecaster(db, { now: () => now, ownerNames: () => ["anna"], onChange: (f) => pushed.push(f) });

function card(id: string, status: string, extra: Record<string, string | number | null> = {}, project = "p1") {
  const row: Record<string, string | number | null> = {
    id, project_id: project, text: `card ${id}`, status, created_at: ago(48), updated_at: ago(1),
    completed_at: status === "done" ? ago(2) : null, ...extra,
  };
  const keys = Object.keys(row);
  db.query(`INSERT INTO tasks (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...Object.values(row));
}

const moved = (taskId: string, content: string, hours: number) =>
  db.query(`INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?,?,'system',?,'status',?)`)
    .run(crypto.randomUUID(), taskId, content, ago(hours));

function milestone(area: string, title: string, project = "p1"): string {
  const a = createArea(db, { projectId: project, name: area }) as { id: string };
  return (createMilestone(db, { areaId: a.id, title }) as { id: string }).id;
}

/** Two areas with the same title, one card with no area. */
function seed() {
  const ui = milestone("UI", "Search");
  const api = milestone("API", "search ");
  card("a", "done");
  card("b", "in_progress", { dispatch_state: "working" });
  card("c", "todo");
  card("d", "review", { review_at: ago(10) });
  for (const [id, m] of [["a", ui], ["b", ui], ["c", api], ["d", api]] as const) linkTask(db, id, m);
  card("e", "todo");
  saveBigCard(db, "p1", { title: "Search", branches: [{ area: null, cards: ["e"] }] });
}

/** Six more closed cards with no area: with `a` they outnumber the four open ones. */
function history() {
  const ids = Array.from({ length: 6 }, (_, i) => `old${i}`);
  ids.forEach((id, i) => card(id, "done", { completed_at: ago(2 + i * 6) }));
  saveBigCard(db, "p1", { title: "Search", branches: [{ area: null, cards: ["e", ...ids] }] });
}

describe("forecast of a big card", () => {
  test("counts every branch, the one with no area included", () => {
    seed();
    const f = forecaster().read("p1", "SEARCH")!;
    expect(f).toMatchObject({ done: 1, total: 5, working: 1, waiting: 1, failed: false });
    expect(f.branches.map((b) => [b.area, b.done, b.total, b.working, b.waiting])).toEqual([
      ["UI", 1, 2, 1, 0], ["API", 0, 2, 0, 1], [null, 0, 1, 0, 0],
    ]);
    expect(f.eta90).not.toBeNull();
    // One closure is too little history to keep a date.
    expect(f.firstEta90).toBeNull();
    expect(f.delayHours).toBeNull();
  });

  test("only mother cards are counted, another project is another big card", () => {
    seed();
    card("kid", "todo", { parent_task_id: "c" });
    card("linked-kid", "todo", { parent_task_id: "c" });
    linkTask(db, "linked-kid", milestone("Docs", "Search"));
    linkTask(db, (card("z", "todo", {}, "p2"), "z"), milestone("UI", "Search", "p2"));
    const run = forecaster();
    run.pass();
    expect(run.read("p1", "search")!.total).toBe(5);
    expect(run.read("p2", "search")).toMatchObject({ projectId: "p2", total: 1, done: 0, eta90: null, brake: { label: "queued" } });
    expect(run.read("p2", "nothing")).toBeNull();
  });

  test("a mother with no place of her own goes where her sub-card was put", () => {
    seed();
    card("m", "todo");
    card("step", "done", { parent_task_id: "m" });
    linkTask(db, "step", milestone("Docs", "Search"));
    const f = forecaster().read("p1", "Search")!;
    expect(f).toMatchObject({ done: 1, total: 6 });
    expect(f.branches.find((b) => b.area === "Docs")).toMatchObject({ total: 1, done: 0 });
  });

  test("a pass with nothing changed computes nothing; a change pushes, and the first estimate stays", () => {
    seed();
    history();
    const run = forecaster();
    expect(run.pass()).toHaveLength(1);
    const first = pushed[0]!;
    expect(run.pass()).toEqual([]);
    expect(pushed).toHaveLength(1);

    now = NOW + 8 * HOUR;
    card("f", "todo", { updated_at: new Date(now).toISOString() });
    linkTask(db, "f", milestone("Docs", "Search"));
    const [next] = run.pass();
    expect(next!.total).toBe(12);
    expect(next!.firstEta90).toBe(first.firstEta90);
    expect(next!.delayHours).toBeGreaterThan(0);
  });

  test("the first estimate waits for enough history", () => {
    seed();
    const run = forecaster();
    expect(run.pass()[0]!.firstEta90).toBeNull();
    history();
    const [f] = run.pass();
    expect(f!.firstEta90).toBe(f!.eta90!);
    expect(f!.delayHours).toBe(0);
  });

  test("closed: real end against the first estimate", () => {
    seed();
    history();
    const run = forecaster();
    run.pass();
    db.query(`UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ?`).run(ago(0), ago(0));
    const [f] = run.pass();
    expect(f).toMatchObject({ done: 11, total: 11, eta90: null, doneAt: ago(0), brake: null });
    expect(f!.errorHours).toBe(Math.round((NOW - Date.parse(f!.firstEta90!)) / HOUR * 10) / 10);
  });

  test("one brake a day: the queue chosen stays until tomorrow", () => {
    seed();
    const run = forecaster();
    const [first] = run.pass();
    // `e` and `c` have waited in todo for two days; `d` waits for a person since ten hours.
    expect(first!.brake).toEqual({ label: "queued", hours: 96 });
    card("g", "review", { review_at: ago(500), updated_at: ago(0) });
    saveBigCard(db, "p1", { title: "Search", branches: [{ area: null, cards: ["e", "g"] }] });
    expect(run.pass()[0]!.brake!.label).toBe("queued");
    now = NOW + 24 * HOUR;
    expect(run.pass()[0]!.brake!.label).toBe("waiting_person");
  });

  test("14 days of closures, life and review send-backs", () => {
    seed();
    moved("a", "in_progress→review", 6);
    moved("a", "review→done", 2);
    moved("b", "review→in_progress · missing test", 3);
    const { trends } = forecaster().read("p1", "Search")!;
    expect(trends.closedPerDay).toHaveLength(14);
    expect(trends.closedPerDay.at(-1)).toBe(1);
    expect(trends.lifeHours.at(-1)).toBe(46);
    expect(trends.bounceShare.at(-1)).toBe(0.5);
    expect(trends.bounceShare[0]).toBeNull();
  });

  test("a failed computation keeps the last good figures and says so", () => {
    seed();
    const run = forecaster();
    run.pass();
    db.run("ALTER TABLE task_comments RENAME TO gone");
    card("h", "todo");
    linkTask(db, "h", milestone("Docs", "Search"));
    expect(run.pass()).toEqual([]);
    expect(run.read("p1", "Search")).toMatchObject({ failed: true, total: 5 });
  });
});
