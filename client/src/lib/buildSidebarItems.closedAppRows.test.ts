/**
 * The closed tabs of no project stay out of every project group.
 *
 * Reported on the board (card 7a60e80e): closed browser pages, the profile and
 * quota pages and a chat opened outside any project sat right under the row of
 * a closed project they have nothing to do with, and read as its children. The
 * rows are built flat, so the contract is twofold: none of them is a child of a
 * project, and in the list they close as one block of their own instead of
 * interleaving with project rows by activity.
 *
 * @covers LAYOUT-26
 */
import { describe, expect, test } from "bun:test";
import { buildSidebarItems, closedAppRowsLast, groupSidebarItemsByState, type SidebarItem } from "./buildSidebarItems";
import type { AttentionRows } from "../state/attention";
import type { ClosedTabRecord } from "../state/pane/adapters/closedTabRecord";
import type { Topic } from "../types";

const PROJECT = "/tmp/eval-project";
const projectPaneId = `project:${encodeURIComponent(PROJECT)}`;
const CHAT_ID = "chat-outside";
const BROWSER_ID = "browser:ctx-outside";

function record(id: string, type: string, closedAt: number, extra: Partial<ClosedTabRecord> = {}): ClosedTabRecord {
  return {
    id: `rec-${id}`,
    closedAt,
    pane: { id, type, title: id } as ClosedTabRecord["pane"],
    groupId: "main",
    groupIndex: 0,
    level: "app",
    ...extra,
  };
}

const looseChat = {
  id: CHAT_ID,
  name: "Chat outside any project",
  createdAt: new Date(1_000).toISOString(),
  updatedAt: new Date(1_000).toISOString(),
  messages: [],
} as unknown as Topic;

function build(): SidebarItem[] {
  return buildSidebarItems({
    topics: { [CHAT_ID]: looseChat },
    workspaceProjects: [PROJECT],
    showArchived: false,
    openPanels: [],
    // The project closed FIRST, the app-level rows after it: by activity alone
    // they would sit above or between project rows.
    closedRecords: [
      record(projectPaneId, "project", 3_000),
      record(BROWSER_ID, "browser", 2_000),
      record(CHAT_ID, "chat", 1_000),
    ],
  });
}

describe("closed tabs of the app level", () => {
  test("a closed browser and a closed chat without a project have no project as parent", () => {
    const items = build();
    const projectRow = items.find((i) => i.type === "project");
    expect(projectRow, "the closed project keeps its row").toBeDefined();
    for (const id of [BROWSER_ID, CHAT_ID]) {
      const row = items.find((i) => i.id === id);
      expect(row, `${id} keeps a top-level row`).toBeDefined();
      expect(row?.closed).toBe(true);
      expect(row?.projectPath).toBeUndefined();
      const parent = items.find((i) => (i.children ?? []).some((c) => c.id === id));
      expect(parent, `${id} is nested under ${parent?.name}`).toBeUndefined();
    }
  });

  test("they close the list as one block, after every project row", () => {
    const { rows, closedAppRows } = closedAppRowsLast(build());
    expect(closedAppRows.map((r) => r.id).sort()).toEqual([BROWSER_ID, CHAT_ID].sort());
    expect(rows.some((r) => r.type === "project")).toBe(true);
    expect(rows.every((r) => !(r.closed && r.type !== "project" && !r.projectPath))).toBe(true);
  });

  test("each side keeps the order it had", () => {
    const a = { id: "a", type: "browser", closed: true } as SidebarItem;
    const p = { id: "p", type: "project", closed: true, projectPath: PROJECT } as SidebarItem;
    const b = { id: "b", type: "chat", closed: true } as SidebarItem;
    const open = { id: "o", type: "chat" } as SidebarItem;
    const { rows, closedAppRows } = closedAppRowsLast([a, p, b, open]);
    expect(rows.map((r) => r.id)).toEqual(["p", "o"]);
    expect(closedAppRows.map((r) => r.id)).toEqual(["a", "b"]);
  });

  test("in the state view they stay in the final block, even a chat waiting for an answer", () => {
    const waiting = { id: "w", type: "chat", name: "w", closed: true, topic: { id: "w" } } as SidebarItem;
    const browser = { id: "b", type: "browser", name: "b", closed: true } as SidebarItem;
    const p = { id: "p", type: "project", name: "p", closed: true, projectPath: PROJECT } as SidebarItem;
    const attention: AttentionRows = new Map([
      ["topic:w", {
        subject: "topic:w", state: "needs-you", reason: "question", outcome: null, detail: null,
        since: "2026-10-03T10:00:00.000Z", epoch: 1, seenEpoch: 0, lit: true, unread: 0,
        turnUnseen: false, lastTurnAt: null, background: [],
      }],
    ]) as AttentionRows;
    const groups = groupSidebarItemsByState([p, waiting, browser], attention);
    expect(groups["needs-you"]).toEqual([]);
    expect(groups.rest.map((r) => r.id)).toEqual(["p", "w", "b"]);
  });
});
