/**
 * The children of an archived chat in the sidebar: it draws no row, so a child
 * nested in it was nowhere, its tab open or not (23/12).
 *
 * @covers TOPIC-LISTED-02
 */
import { describe, expect, test } from "bun:test";
import { buildSidebarItems, type SidebarItem } from "./buildSidebarItems";
import type { TerminalSessionInfo, Topic } from "../types";

const PROJECT = "/work/app";
const PROJECT_PANE = `project:${encodeURIComponent(PROJECT)}`;
const AT = "2026-12-23T10:00:00.000Z";

const chat = (id: string, extra: Partial<Topic> = {}): Topic => ({
  id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "", icon: "",
  createdAt: AT, updatedAt: AT, archived: false, projectPath: PROJECT, ...extra,
} as Topic);
const terminal = (id: string, cwd: string): TerminalSessionInfo =>
  ({ id, name: id, createdAt: AT, cwd, command: "claude", clients: 0, type: "claude-code", parentSessionKey: "topic:orch" }) as TerminalSessionInfo;
const base = { workspaceProjects: [], browserContexts: [], showArchived: false, projectOpenPanes: {} };
const inProject = (items: SidebarItem[]) => items.find((i) => i.id === `project:${PROJECT}`)?.children ?? [];

describe("children of an archived chat", () => {
  test("a chat with its tab open has its row in the project, open", () => {
    const opts = { ...base, topics: { orch: chat("orch", { archived: true }), kid: chat("kid", { subagentOf: "topic:orch" }) }, terminalSessions: [] };
    const rows = inProject(buildSidebarItems({ ...opts, openPanels: [PROJECT_PANE, "kid"] }));
    expect(rows.map((c) => [c.id, c.closed ?? false])).toEqual([["kid", false]]);
    // With the archived rows shown the parent has a row again, and nests it.
    const all = inProject(buildSidebarItems({ ...opts, showArchived: true, openPanels: [PROJECT_PANE, "orch", "kid"] }));
    expect(all.map((c) => [c.id, c.subAgents?.map((s) => s.id)])).toEqual([["orch", ["kid"]]]);
  });

  test("a terminal has a row of its own, loose or in its project", () => {
    const opts = {
      ...base,
      topics: { orch: chat("orch", { archived: true, projectPath: undefined }) },
      terminalSessions: [terminal("loose", "/home/me"), terminal("inside", PROJECT)],
      openPanels: [PROJECT_PANE],
    };
    const items = buildSidebarItems(opts);
    expect(items.some((i) => i.id === "terminal:loose")).toBe(true);
    expect(inProject(items).map((c) => c.id)).toEqual(["terminal:inside"]);
    const all = buildSidebarItems({ ...opts, showArchived: true });
    expect(all.find((i) => i.id === "orch")?.subAgents?.map((s) => s.id).sort()).toEqual(["terminal:inside", "terminal:loose"]);
    expect(all.some((i) => i.id === "terminal:loose")).toBe(false);
  });
});
