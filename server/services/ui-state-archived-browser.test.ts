/**
 * @covers TOPIC-PURGE-01
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { removeTopicFromUiStateValue } from "../routes/topics-ui-state";
import { purgeArchivedBrowserPanes } from "./ui-state-orphan-cleanup";

const ARCHIVED = "26a6d0a2-1151-42a9-b393-cc90b5a49976";
const LIVE = "849698d9-4334-4ce8-86cd-bb46253e0301";
const browserPane = (id: string) => ({ id: `browser:${id}`, type: "browser", title: "t", url: "https://x" });

describe("archived chat's browser tab", () => {
  it("archiving drops browser:<id> from a project's nonChatPanes, bystanders stay", () => {
    const v = { nonChatPanes: [browserPane(ARCHIVED), browserPane(LIVE)], openChatTopicIds: [] };
    expect(removeTopicFromUiStateValue(v, ARCHIVED)).toBe(true);
    expect(v.nonChatPanes.map((p) => p.id)).toEqual([`browser:${LIVE}`]);
  });

  it("archiving drops browser:<id> from pane-store-v2 and tombstones it", () => {
    const pid = `browser:${ARCHIVED}`;
    const v: { panes: Record<string, unknown>; groups: { g: { id: string; paneIds: string[] } }; closedStack: unknown[]; tombstones?: Record<string, number> } = { panes: { [pid]: browserPane(ARCHIVED) }, groups: { g: { id: "g", paneIds: [pid] } }, closedStack: [] };
    expect(removeTopicFromUiStateValue(v, ARCHIVED)).toBe(true);
    expect(v.panes[pid]).toBeUndefined();
    expect(v.groups.g.paneIds).toEqual([]);
    expect(typeof v.tombstones?.[pid]).toBe("number");
  });

  it("boot sweep drops stale browser tabs of archived chats only, and is idempotent", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, archived INTEGER)");
    db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
    db.run("INSERT INTO topics VALUES (?, 1), (?, 0)", [ARCHIVED, LIVE]);
    const key = "topics-project-panes-cmyhtn";
    db.run("INSERT INTO ui_state VALUES (?, ?, 2, 7, '')", [
      key,
      JSON.stringify({ nonChatPanes: [browserPane(ARCHIVED), browserPane(LIVE), { id: "browser:new-abc", type: "browser" }], openChatTopicIds: [] }),
    ]);
    const report = purgeArchivedBrowserPanes(db);
    expect(report.refsRemoved).toBe(1);
    const row = db.query("SELECT value, server_seq FROM ui_state WHERE key = ?").get(key) as { value: string; server_seq: number };
    expect(JSON.parse(row.value).nonChatPanes.map((p: { id: string }) => p.id)).toEqual([`browser:${LIVE}`, "browser:new-abc"]);
    expect(row.server_seq).toBeGreaterThan(7);
    expect(purgeArchivedBrowserPanes(db).rowsAffected).toBe(0);
  });
});
