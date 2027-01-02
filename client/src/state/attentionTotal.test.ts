/**
 * `chromeAttentionSubjects`: the ONE number the OS chrome paints (Dock badge, tray
 * glyph, PWA badge) and the inbox's button. The contract worth pinning is the
 * PARITY of CHROME-COUNT-01 (tasks.md 3.4): for the same attention state, the
 * chrome total equals the sidebar rows that show a lit tier plus the lit cards
 * the tray lists, and the expectation is computed from the very
 * helpers those surfaces call (`buildSidebarItems`, `boardLitCards`), never
 * from a number typed by hand.
 *
 * @covers CHROME-COUNT-01, NOTIF-ONE-02, ATTN-08
 */
import { describe, test, expect } from "bun:test";
import { TRAY_CHAT_ROWS, chromeAttentionSubjects, notificationsToWithdraw, subjectOfPushTag, trayChatItems } from "./attentionTotal";
import { boardLitCards } from "./attentionRollups";
import { buildSidebarItems, type SidebarItem } from "../lib/buildSidebarItems";
import type { AttentionSnapshot } from "../../../shared/attention";
import type { Topic, TerminalSessionInfo } from "../types";

/** How many things the lit cards ask. */
const litCards = (...of: Parameters<typeof boardLitCards>) => boardLitCards(...of).reduce((n, c) => n + c.attention.count, 0);

const topic = (id: string, over: Partial<Topic> = {}): Topic =>
  ({ id, name: id, sessionKey: `topic:${id}`, ...over } as Topic);

const term = (id: string): TerminalSessionInfo =>
  ({ id, name: `term ${id}`, createdAt: new Date(0).toISOString(), cwd: "/nowhere", command: "claude", clients: 1, type: "claude-code" });

function snap(subject: string, over: Partial<AttentionSnapshot> = {}): AttentionSnapshot {
  return {
    subject, state: "idle", reason: null, outcome: null, detail: null, since: "2026-10-03T10:00:00.000Z",
    epoch: 1, seenEpoch: 0, lit: false, unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
  };
}
const done = (subject: string, over: Partial<AttentionSnapshot> = {}) => snap(subject, { state: "finished", outcome: "done", lit: true, ...over });
const ask = (subject: string, reason: AttentionSnapshot["reason"] = "question") => snap(subject, { state: "needs-you", reason, lit: true });
const rowsOf = (...rows: AttentionSnapshot[]) => new Map(rows.map((r) => [r.subject, r]));

/** Every sidebar row (children included) that shows a lit tier. */
function litRows(items: SidebarItem[]): number {
  let n = 0;
  for (const i of items) {
    if (i.type !== "project" && i.notificationCount > 0) n++;
    if (i.children) n += litRows(i.children);
  }
  return n;
}

const fixture = () => {
  const topics = {
    a: topic("a"), b: topic("b"), c: topic("c"), bg: topic("bg"), seen: topic("seen"),
    old: topic("old", { archived: true }),
  };
  const terminals = [term("s1"), term("s2")];
  const rows = rowsOf(
    done("topic:a", { unread: 5 }),
    ask("topic:b", "permission"),
    done("topic:c", { outcome: "error" }),
    snap("topic:bg", { state: "working", unread: 2, background: [{ id: "x", kind: "bash", label: "sleep", startedAt: "" }] }),
    snap("topic:seen", { state: "finished", outcome: "done", lit: false, epoch: 3, seenEpoch: 3, unread: 4 }),
    done("topic:old"),
    done("terminal:s1"),
    snap("terminal:s2", { state: "working" }),
    ask("task:r1", "review"),
    ask("task:p1", "parked"),
    ask("task:w1", "permission"),
  );
  return { topics, terminals, rows };
};

describe("chromeAttentionSubjects", () => {
  test("a chat this window does not know is not counted until the server says it is open", () => {
    const rows = rowsOf(done("topic:a", { unread: 1 }));
    expect(chromeAttentionSubjects(rows, {}, [])).toEqual([]);
    expect(chromeAttentionSubjects(rows, { a: topic("a") }, [])).toHaveLength(1);
  });

  test("counts the lit SUBJECTS: chats, terminals and cards, an archived chat never", () => {
    const f = fixture();
    expect(chromeAttentionSubjects(f.rows, f.topics, f.terminals).map((s) => s.key).sort()).toEqual(
      ["task:p1", "task:r1", "task:w1", "terminal:s1", "topic:a", "topic:b", "topic:c"],
    );
  });

  test("a chat with many unread messages is ONE, not the message sum", () => {
    expect(chromeAttentionSubjects(rowsOf(done("topic:a", { unread: 39 })), { a: topic("a") }, []).length).toBe(1);
  });

  test("work that runs on its own and a chat already seen count zero, whatever their unread", () => {
    const f = fixture();
    const subjects = chromeAttentionSubjects(f.rows, f.topics, f.terminals).map((s) => s.key);
    expect(subjects).not.toContain("topic:bg");
    expect(subjects).not.toContain("topic:seen");
    expect(subjects).not.toContain("terminal:s2");
  });

  test("PARITY: lit sidebar rows + the lit cards = the chrome number", () => {
    const f = fixture();
    const items = buildSidebarItems({
      topics: f.topics, terminalSessions: f.terminals, showArchived: false, attention: f.rows,
      openPanels: ["a", "b", "c", "bg", "seen", "terminal:s1", "terminal:s2"],
    });
    const board = litCards(f.rows, [], null);
    expect(litRows(items) + board).toBe(chromeAttentionSubjects(f.rows, f.topics, f.terminals).length);
  });

  test("PARITY holds with 'show archived' on: the archived row is listed and carries no number", () => {
    const f = fixture();
    const items = buildSidebarItems({ topics: f.topics, terminalSessions: f.terminals, showArchived: true, attention: f.rows, openPanels: ["terminal:s1"] });
    expect(items.find((i) => i.id === "old")?.notificationCount).toBe(0);
    expect(litRows(items) + litCards(f.rows, [], null)).toBe(chromeAttentionSubjects(f.rows, f.topics, f.terminals).length);
  });

  test("PARITY when a lit terminal leaves the roster (its PTY crashed mid-turn, the reaper parked it): it counts nowhere", () => {
    // Review 2, surfaces B1: the sidebar, the project row and the agents menu
    // read the roster; the Dock, the tray and the inbox kept the exited one.
    const topics = { a: topic("a") };
    const rows = rowsOf(done("topic:a"), done("terminal:gone", { outcome: "error" }), done("terminal:s1"));
    const roster = [term("s1")];
    const items = buildSidebarItems({ topics, terminalSessions: roster, showArchived: false, attention: rows, openPanels: ["a", "terminal:gone", "terminal:s1"] });
    const subjects = chromeAttentionSubjects(rows, topics, roster);
    expect(subjects.map((s) => s.key).sort()).toEqual(["terminal:s1", "topic:a"]);
    expect(litRows(items) + litCards(rows, [], null)).toBe(chromeAttentionSubjects(rows, topics, roster).length);
    expect(trayChatItems(subjects, rows, topics, roster).map((i) => i.id)).not.toContain("terminal:gone");
  });

  test("seeing a chat drops exactly its ONE and nothing else", () => {
    const f = fixture();
    const before = chromeAttentionSubjects(f.rows, f.topics, f.terminals).length;
    const after = new Map(f.rows);
    after.set("topic:a", done("topic:a", { lit: false, seenEpoch: 1 }));
    expect(chromeAttentionSubjects(after, f.topics, f.terminals).length).toBe(before - 1);
  });

  test("nothing lit is 0, the cleared badge", () => {
    expect(chromeAttentionSubjects(new Map(), {}, []).length).toBe(0);
  });
});

describe("trayChatItems: the tray lists the chats and terminals its number counts", () => {
  test("only what waits for the person; cards ride the board groups", () => {
    const topics = { a: topic("a"), b: topic("b") };
    const rows = rowsOf(
      done("topic:a", { since: "2026-10-03T10:05:00.000Z" }),
      ask("topic:b"),
      done("terminal:s1", { since: "2026-10-03T10:09:00.000Z" }),
      ask("task:r1", "review"),
    );
    const items = trayChatItems(chromeAttentionSubjects(rows, topics, [term("s1")]), rows, topics, [term("s1")]);
    // The finished chat and terminal are not in the number, so not in the menu.
    expect(items).toEqual([{ id: "b", title: "b" }]);
  });

  test("the menu stays short", () => {
    const topics: Record<string, Topic> = {};
    const all: AttentionSnapshot[] = [];
    for (let i = 0; i < TRAY_CHAT_ROWS + 4; i++) { topics[`t${i}`] = topic(`t${i}`); all.push(ask(`topic:t${i}`)); }
    const rows = rowsOf(...all);
    expect(trayChatItems(chromeAttentionSubjects(rows, topics, []), rows, topics, [])).toHaveLength(TRAY_CHAT_ROWS);
  });
});

describe("the phone's delivered notifications (tasks.md 3.8)", () => {
  test("a push tag names its subject, the new form and the old per-kind tags", () => {
    expect(subjectOfPushTag("topic:a")).toBe("topic:a");
    expect(subjectOfPushTag("terminal:s1")).toBe("terminal:s1");
    expect(subjectOfPushTag("chat-end-a")).toBe("topic:a");
    expect(subjectOfPushTag("chat-error-a")).toBe("topic:a");
    expect(subjectOfPushTag("chat-wait-a")).toBe("topic:a");
    expect(subjectOfPushTag("task-review-r1")).toBe("task:r1");
    expect(subjectOfPushTag("task-park-p1")).toBe("task:p1");
    expect(subjectOfPushTag("task-review-new")).toBeNull();
    expect(subjectOfPushTag("topics-notification")).toBeNull();
    expect(subjectOfPushTag(undefined)).toBeNull();
  });

  test("on attention:init the page withdraws the notifications whose subject is no longer lit, and only those", () => {
    const rows = rowsOf(done("topic:still"), ask("task:r1", "review"));
    const delivered = [
      { tag: "chat-end-read" }, { tag: "chat-end-still" }, { tag: "task-review-r1" },
      { tag: "task-park-requeued" }, { tag: "topics-notification" }, {},
    ];
    expect(notificationsToWithdraw(delivered, rows).map((n) => n.tag)).toEqual(["chat-end-read", "task-park-requeued"]);
  });
});
