/**
 * A project registered inside an agent's home: open, it had no row anywhere,
 * because the whole home was read as the agent's (30/12).
 *
 * @covers PROJECT-20
 */
import { afterEach, describe, expect, test } from "bun:test";
import { buildSidebarItems } from "./buildSidebarItems";
import { agentTopicIds } from "./agentSessions";
import { getRegisteredProjects, setRegisteredProjects } from "../state/archivedProjects";
import type { Topic } from "../types";

const HOME = "/Users/a/.topics/agents/helper";
const CASE = `${HOME}/private/case`;
const AT = "2026-12-30T10:00:00.000Z";
const chat = (id: string, projectPath: string): Topic => ({
  id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "", icon: "",
  createdAt: AT, updatedAt: AT, archived: false, projectPath,
} as Topic);
const topics = { mine: chat("mine", CASE), its: chat("its", HOME), draft: chat("draft", `${HOME}/private/other`) };
const rows = () => buildSidebarItems({
  topics, terminalSessions: [], browserContexts: [], showArchived: false, projectOpenPanes: {}, workspaceProjects: [],
  openPanels: [`project:${encodeURIComponent(CASE)}`, "mine"], registeredProjects: getRegisteredProjects(),
}).filter((i) => i.type === "project").map((i) => [i.projectPath, (i.children ?? []).map((c) => c.id)]);

afterEach(() => setRegisteredProjects([]));

describe("a project in an agent's home", () => {
  test("registered, it has its row and its chat; the rest stays the agent's", () => {
    // The same topics map before and after: the answer must follow the registry, not the map.
    expect(rows()).toEqual([]);
    expect([...agentTopicIds(topics)].sort()).toEqual(["draft", "its", "mine"]);
    setRegisteredProjects([CASE]);
    expect(rows()).toEqual([[CASE, ["mine"]]]);
    expect([...agentTopicIds(topics)].sort()).toEqual(["draft", "its"]);
  });

  test("the home itself is the agent's even when it is registered", () => {
    setRegisteredProjects([HOME]);
    expect(rows()).toEqual([]);
    expect(agentTopicIds(topics).size).toBe(3);
  });
});
