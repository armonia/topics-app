/**
 * The conversion of the container projects, on a database shaped like a real
 * one: six containers, four of them with their window open, one private, one
 * pinned. What is asserted is what the sidebar draws afterwards, on a device
 * that still holds the old windows.
 *
 * @covers TOPIC-FOLDER-03
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSidebarItems } from "../../client/src/lib/buildSidebarItems";
import { buildFolderRows, withoutFiled } from "../../client/src/lib/sidebarFolderRows";
import { emptyProject } from "../../client/src/lib/sidebarProjectFamilies";
import { paneReducer } from "../../client/src/state/pane/reducers/panes";
import { blankPaneState, overTheWire } from "../../client/src/state/pane/testSupport";
import { runMigrations } from "../../scripts/lib/db/db";
import { loadFolderTree } from "../../server/services/sidebar-folders";
import { restoreSidebarFolders } from "../../scripts/lib/sidebar-folder-restore";
import { projectPaneId } from "../../scripts/lib/db/canonical-pane-state";

const MIGRATIONS = join(import.meta.dir, "../../runtime/db/migrations");
const FOLDERS = readdirSync(MIGRATIONS).find((f) => f.endsWith("-sidebar-folders.sql"))!;
const root = mkdtempSync(join(tmpdir(), "folders-conversion-"));
let db: Database;

const NAMES = ["one", "two", "three", "four", "five", "six"];
const OPEN = ["one", "two", "three", "four"];
const PRIVATE = "five";
const PINNED = "six";

const pathOf = (id: string) => join(root, "disk", id);
const kidOf = (id: string) => `${pathOf(id)}-kid`;
const windows = OPEN.map((id) => projectPaneId(pathOf(id)));
const keep = projectPaneId(kidOf("one"));

const paneSnapshot = () => ({
  panes: Object.fromEntries([...windows, keep].map((id) => [id, { id, type: "project", title: "w", projectPath: decodeURIComponent(id.slice("project:".length)) }])),
  groups: { "group:default": { id: "group:default", paneIds: [...windows, keep] } },
  groupOrder: ["group:default"],
  closedStack: [{ id: projectPaneId(pathOf(PRIVATE)), closedAt: 1000, pane: { id: projectPaneId(pathOf(PRIVATE)), type: "project" }, groupId: "group:default", groupIndex: 0, level: "app", seq: 1 }],
  tombstones: {},
});

const stored = (key: string) => JSON.parse((db.query("SELECT value FROM ui_state WHERE key = ?").get(key) as { value: string }).value);

beforeAll(() => {
  const into = join(root, "base/runtime/db/migrations");
  mkdirSync(into, { recursive: true });
  const copy = (keepFile: (f: string) => boolean) => {
    for (const f of readdirSync(MIGRATIONS)) if (f.endsWith(".sql") && keepFile(f)) copyFileSync(join(MIGRATIONS, f), join(into, f));
  };
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  copy((f) => f < FOLDERS);
  db = new Database(join(root, "topics.db"));
  runMigrations(db, join(root, "base"));

  const project = (id: string, path: string, parent: string | null, incognito = 0) => {
    mkdirSync(path, { recursive: true });
    db.run(
      "INSERT INTO projects (id, name, slug, path, archived, parent_id, merge_mode, incognito, owner_person_id, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, 'accorpa', ?, ?, 'now', 'now')",
      [id, `Box ${id}`, id, path, parent, incognito, incognito ? "me" : null],
    );
  };
  for (const id of NAMES) {
    project(id, pathOf(id), null, id === PRIVATE ? 1 : 0);
    writeFileSync(join(pathOf(id), "README.md"), "# box\n");
    project(`${id}-kid`, kidOf(id), id);
  }
  const ui = (key: string, value: unknown, seq: number) =>
    db.run("INSERT OR REPLACE INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES (?, ?, 2, ?, 'now')", [key, JSON.stringify(value), seq]);
  ui("sidebar-state", { pinnedItems: ["keep", `project:${pathOf(PINNED)}`], pinnedLayout: [{ keys: ["keep", `project:${pathOf(PINNED)}`], widths: [0.5, 0.5] }] }, 1);
  ui("pane-store-v2", paneSnapshot(), 2);

  copy((f) => f === FOLDERS);
  runMigrations(db, join(root, "base"));
  quiet.mockRestore();
});

afterAll(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

/** The open windows of a device that had them all open before the upgrade, once it hears the server. */
function devicePanels(): { open: string[]; closed: string[] } {
  const state = blankPaneState();
  paneReducer(state, { type: "HYDRATE_FROM_SNAPSHOT", payload: { snapshot: overTheWire({ ...paneSnapshot(), server_seq: 2, seq: 2 }) as never } });
  paneReducer(state, { type: "HYDRATE_FROM_SNAPSHOT", payload: { snapshot: overTheWire({ ...stored("pane-store-v2"), server_seq: 99, seq: 99 }) as never } });
  return { open: Object.values(state.groups).flatMap((g) => g.paneIds), closed: state.closedStack.map((r) => r.id) };
}

function column() {
  const projects = db.query("SELECT name, path, archived FROM projects").all() as { name: string; path: string; archived: number }[];
  const items = buildSidebarItems({
    topics: {},
    workspaceProjects: projects.filter((p) => !p.archived).map((p) => p.path),
    archivedProjects: new Set(projects.filter((p) => p.archived).map((p) => p.path)),
    showArchived: false,
    openPanels: devicePanels().open,
    pinnedIds: new Set(stored("sidebar-state").pinnedItems as string[]),
  });
  const rows = buildFolderRows(items, loadFolderTree(db), { missing: (key) => (key.startsWith("project:") ? emptyProject(key.slice("project:".length), false) : null) });
  return { rows, loose: withoutFiled(items, rows.filed) };
}

test("six containers become six folders, and none of them is also a row", () => {
  const { rows, loose } = column();
  expect(rows.roots.map((n) => n.folder.name).sort()).toEqual(NAMES.map((id) => `Box ${id}`).sort());
  expect(rows.roots.map((n) => n.entries.length)).toEqual(NAMES.map(() => 1));
  const containers = new Set(NAMES.map((id) => `project:${pathOf(id)}`));
  expect(loose.map((i) => i.id).filter((id) => containers.has(id))).toEqual([]);
});

test("the windows of the containers are gone, the others stay", () => {
  expect(devicePanels()).toEqual({ open: [keep], closed: [] });
});

test("the pin of a container passes to its folder, in its place", () => {
  const folder = `folder:${PINNED}`;
  expect(stored("sidebar-state")).toEqual({ pinnedItems: ["keep", folder], pinnedLayout: [{ keys: ["keep", folder], widths: [0.5, 0.5] }] });
});

test("a private container makes a private folder", () => {
  expect(db.query("SELECT id, incognito, owner_person_id FROM sidebar_folders WHERE incognito = 1").all())
    .toEqual([{ id: PRIVATE, incognito: 1, owner_person_id: "me" }]);
});

test("the copy taken before the conversion brings projects, pins and windows back", () => {
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  restoreSidebarFolders(db);
  quiet.mockRestore();
  expect(db.query("SELECT COUNT(*) AS n FROM projects WHERE archived = 1").get()).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM projects WHERE parent_id IS NOT NULL AND merge_mode = 'accorpa'").get()).toEqual({ n: 6 });
  expect(stored("sidebar-state").pinnedItems).toEqual(["keep", `project:${pathOf(PINNED)}`]);
  expect(Object.keys(stored("pane-store-v2").panes).sort()).toEqual([...windows, keep].sort());
  expect(loadFolderTree(db)).toEqual({ folders: [], items: [] });
});
