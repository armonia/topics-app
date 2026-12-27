/**
 * A green card left in review with no land order turns the cards voice red.
 *
 * @covers CHECK-05
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EMBEDDED_MIGRATIONS } from "../db/migrations-embedded";
import { parseSettings, sampleTopics, voices } from "./topics-check";
import { setup, stuck, sample, ON_BOARD, T } from "./topics-check-cures.fixture";

const NOW = Date.parse("2026-11-22T12:00:00.000Z");
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const settings = parseSettings(null);

function board(...cards: Record<string, string | null>[]): Database {
  const d = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) d.run(m.sql);
  cards.forEach((extra, i) => {
    const row: Record<string, string | null> = {
      id: `c${i}`, project_id: "p1", text: "c", status: "review", created_at: ago(9), updated_at: ago(9),
      review_at: ago(3), checks_at: ago(3), checks_state: "pass", delivery_commit: "abc", checks_commit: "abc", ...extra,
    };
    const keys = Object.keys(row);
    d.query(`INSERT INTO tasks (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]!));
  });
  return d;
}
const stuckIds = (d: Database) => sampleTopics(d, NOW).stuck.map((c) => c.id);
function say(d: Database, content: string) {
  d.query("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES ('q', 'c0', 'agent:a1', ?, ?)").run(content, ago(3));
}

describe("green card in review with no land order", () => {
  test("after two hours the cards voice is red and says how many wait to land", () => {
    const s = sampleTopics(board({}), NOW);
    expect(s.stuck).toEqual([{ id: "c0", status: "review", hours: 3, cause: "green-unqueued" }]);
    const v = voices([s], settings)[0]!;
    expect(v.red).toBe(true);
    expect(v.detail).toContain("1 verdi da unire");
  });

  test("a delivery that only offers to land, or asks a bare ok, is still nobody's", () => {
    const d = board({ human_ask: "Ok a landare a CI verde?" });
    say(d, "```question\nPronta.\n- Landa su main\n```");
    expect(stuckIds(d)).toEqual(["c0"]);
  });

  test.each<[string, Record<string, string | null>]>([
    ["queued to land", { land_intent: "auto" }],
    ["already landed", { landing_state: "landed" }],
    ["green less than two hours ago", { checks_at: ago(1) }],
    ["red", { checks_state: "fail" }],
    ["green on an older commit", { checks_commit: "old" }],
    ["waiting for a person", { human_ask: "Quale colore vuoi per la home?" }],
    ["an agent still on it", { dispatch_state: "working" }],
  ])("%s: not counted", (_name, extra) => {
    expect(stuckIds(board(extra))).toEqual([]);
  });

  test("a real question in the thread waits for a person", () => {
    const d = board({});
    say(d, "```question\nQuale effetto per la home?\n- Fluido\n- Goccia\n```");
    expect(stuckIds(d)).toEqual([]);
  });

  test("the two-hour limit is a setting", () => {
    expect(sampleTopics(board({}), NOW, { ...settings.thresholds, reviewStuckHours: 4 }).stuck).toEqual([]);
  });

  test("it asks for no seat", () => {
    const s = sampleTopics(board({}), NOW);
    const node = { id: "n1", name: "n1", online: true, cards: 0, heartbeatAt: 0 };
    const earlier = { ...s, at: NOW - 300_000, machines: [{ ...node, slots: 4 }], stuck: [] };
    const samples = [earlier, { ...s, machines: [{ ...node, slots: 0 }] }];
    expect(voices(samples, settings)[1]!.hoursLost).toBe(0);
  });

  test("two green cards open one investigation card, not two", () => {
    const h = setup(); h.card("a", null, "review"); h.card("b", null, "review");
    const found = ["a", "b"].map((id) => ({ ...stuck(id, "green-unqueued"), status: "review" as const }));
    expect(h.cures.run(sample(found), T, ON_BOARD).map((r) => [r.key, r.outcome])).toEqual([["green-unqueued", "investigated"]]);
    expect(h.opened().length).toBe(1);
  });

  test("the investigation card names every green card, not one of them", () => {
    const h = setup(); h.card("a", null, "review"); h.card("b", null, "review");
    const found = ["a", "b"].map((id) => ({ ...stuck(id, "green-unqueued"), status: "review" as const }));
    h.cures.run(sample(found), T, ON_BOARD);
    const body = h.svc.get(h.opened()[0]!.id)!.task.description;
    expect(body).toContain("2 card");
    expect(body).toContain("a, b");
    expect(body).toContain("tutta la colonna review"); // allow-italian: board card body
  });
});
