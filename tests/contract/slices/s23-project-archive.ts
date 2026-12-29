/**
 * S23, «Archive project» and «Restore project» (PROJECT-16): the gesture empties
 * the project's tabs and pins, and restoring puts back exactly what it closed. A
 * chat archived before it stays archived, and a card of the project is not touched.
 *
 * The folders are not on disk on purpose: a fixed path gives a fixed record key.
 *
 * @covers RUSTSRV-01 PROJECT-16
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { projectIdForPath } from "../../../shared/board";
import { projectPanesKey } from "../../../shared/project-keys";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

const PROJECT = "/contract/project-archive";
const LOOSE = "/contract/project-archive-loose";

export function cases(target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  /** Ids differ at every run: each one reads as the name it was kept under. */
  const named = (value: unknown): any => JSON.parse(
    Object.entries(kept).reduce((text, [name, id]) => text.replaceAll(String(id), `<${name}>`), JSON.stringify(value)),
  );
  const only = (pick: (body: any) => object) => (body: any) => {
    const made = named(pick(body));
    for (const key of Object.keys(body)) delete body[key];
    Object.assign(body, made);
  };
  const chat = (name: string, projectPath: string): Case => later({
    name: `a chat: ${name}`, method: "POST", path: () => "/api/topics", body: () => ({ name, projectPath }), match: "keys",
    keep: keep(name, (t) => t.id),
  });
  const put = (name: string, key: string, value: () => object): Case =>
    later({ name, method: "PUT", path: () => `/api/ui-state/${key}`, body: value, match: "keys" });
  const record = (name: string, key: string): Case =>
    ({ name, method: "GET", path: `/api/ui-state/${key}`, match: "value", keep: only((b) => ({ value: b?.value ?? null })) });
  const gesture = (name: string, body: () => object): Case => later({
    name, method: "POST", path: () => "/api/topics/bulk-archive", body, match: "value",
    keep: only((b) => ({
      count: b.count,
      chats: b.topics.map((t: any) => `${t.name}:${t.archived}`).sort(),
      remember: b.remember ?? null,
    })),
  });
  const chatState = (name: string): Case => later({
    name: `the chat ${name} after the restore`, method: "GET", path: () => `/api/topics/${kept[name]}`, match: "value",
    keep: only((b) => ({ archived: !!(b.topic ?? b).archived })),
  });
  const panes = projectPanesKey(PROJECT);
  const loosePanes = projectPanesKey(LOOSE);
  const board = projectIdForPath(PROJECT);

  /** The `projects` row, written by hand: a folder that is not on disk cannot be registered. */
  const registered = (next: Case): Case => {
    const path = next.path;
    Object.defineProperty(next, "path", {
      enumerable: true,
      get: () => {
        const db = new Database(join(target.dataDir, "topics.db"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          db.run("INSERT OR IGNORE INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('contract-archive', 'contract-archive', 'contract-archive', ?, '2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05.000Z')", [PROJECT]);
        } finally { db.close(); }
        return path;
      },
    });
    return next;
  };

  return [
    chat("open", PROJECT),
    chat("old", PROJECT),
    later({ name: "one chat is archived long before", method: "DELETE", path: () => `/api/topics/${kept.old}`, body: () => ({ archived: true }), match: "keys" }),
    { name: "nothing starts by itself", method: "PATCH", path: "/api/all-boards/settings", body: { autoDispatch: false }, match: "shape" },
    later({ name: "an open card of the project", method: "POST", path: () => `/api/boards/${board}/tasks`, body: () => ({ text: "Still to do" }), match: "keys", keep: keep("card", (b) => (b.task ?? b).id) }),
    put("the tabs of the project", panes, () => ({
      nonChatPanes: [{ id: "terminal:contract", type: "terminal", title: "Shell" }, { id: "browser:contract", type: "browser", title: "Page" }],
      openChatTopicIds: [kept.open],
      activeChatTopicId: kept.open,
    })),
    put("a pinned project", "sidebar-state", () => ({ pinnedItems: ["topic-first", `project:${PROJECT}`, "topic-last"] })),

    // The order of the gesture: the row first, which drops the pin, then the chats.
    registered({ name: "archive the row", method: "POST", path: "/api/projects/contract-archive/archive", body: {}, match: "keys" }),
    record("the row took the pin", "sidebar-state"),
    gesture("archive the project", () => ({ projectPath: PROJECT, archived: true, root: PROJECT, remember: { tabs: ["a-tab"] } })),
    record("the tabs are gone", panes),
    record("the pin is gone", "sidebar-state"),
    gesture("archiving again keeps the note", () => ({ projectPath: PROJECT, archived: true, root: PROJECT })),
    gesture("restore the project", () => ({ projectPath: PROJECT, archived: false, restoreGesture: true })),
    record("the tabs are back", panes),
    record("the pin is back where it was", "sidebar-state"),
    chatState("open"),
    chatState("old"),
    later({
      name: "the card is as it was", method: "GET", path: () => `/api/boards/${board}/tasks`, match: "value",
      keep: only((b) => ({ cards: (b.tasks ?? b).map((t: any) => `${t.text}:${t.status}`) })),
    }),
    gesture("a second restore reopens nothing", () => ({ projectPath: PROJECT, archived: false, restoreGesture: true })),

    // A folder with no `projects` row: the pins that would hold its row go, and come back.
    chat("loose", LOOSE),
    put("the tabs of the folder", loosePanes, () => ({ nonChatPanes: [{ id: "browser:left", type: "browser", title: "Left" }], openChatTopicIds: [] })),
    put("pins that hold its row", "sidebar-state", () => ({ pinnedItems: [kept.loose, "browser:left", "browser:closed", "kept-pin"] })),
    gesture("archive the folder", () => ({ projectPath: LOOSE, archived: true, unpinContents: true, unpinPaneIds: ["browser:closed", "kept-pin"] })),
    record("its pins are gone, the others stay", "sidebar-state"),
    record("its tabs are gone", loosePanes),
    gesture("restore the folder", () => ({ projectPath: LOOSE, archived: false, restoreGesture: true })),
    record("its pins are back", "sidebar-state"),
    record("its tabs are back", loosePanes),
  ];
}
