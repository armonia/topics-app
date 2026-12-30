/**
 * A project made on purpose is in the sidebar before any window opens it, an
 * agent's folder included. On 29/12 Jarvis made one in its own folder, said it
 * was there, and the owner asked for it twice more: no list could show it.
 *
 * @covers PROJECT-LISTED-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import { buildSidebarItems } from "./buildSidebarItems";
import { agentTopicIds } from "./agentSessions";
import { setRegisteredProjects } from "../state/archivedProjects";
import type { Topic } from "../types";

const HOME = "/home/me/.topics/agents/jarvis";
const MADE = `${HOME}/private/papers`;
const AT = "2026-12-29T16:06:27.000Z";
const base = { workspaceProjects: [], browserContexts: [], terminalSessions: [], showArchived: false, projectOpenPanes: {}, openPanels: [] as string[] };
const chat = (id: string, extra: Partial<Topic> = {}): Topic => ({
  id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "", icon: "",
  createdAt: AT, updatedAt: AT, archived: false, projectPath: MADE, ...extra,
} as Topic);
const rows = (opts: Partial<Parameters<typeof buildSidebarItems>[0]>, registered: string[]) => {
  setRegisteredProjects(registered);
  return buildSidebarItems({ ...base, topics: {}, registeredProjects: new Set(registered), ...opts });
};
afterEach(() => setRegisteredProjects([]));

describe("a project made on purpose", () => {
  test("has a closed row with no tab and no chat", () => {
    const items = rows({ listedProjects: new Set(["/work/new"]) }, ["/work/new", "/work/old"]);
    expect(items.map((i) => [i.id, i.closed, i.archived])).toEqual([["project:/work/new", true, false]]);
  });

  test("has it below an agent's home too, open or closed", () => {
    expect(rows({ listedProjects: new Set([MADE]) }, [MADE]).map((i) => i.id)).toEqual([`project:${MADE}`]);
    const open = rows({ openPanels: [`project:${encodeURIComponent(MADE)}`] }, [MADE]);
    expect(open.map((i) => [i.id, i.closed ?? false])).toEqual([[`project:${MADE}`, false]]);
  });

  test("leaves once archived", () => {
    expect(rows({ listedProjects: new Set([MADE]), archivedProjects: new Set([MADE]) }, [MADE])).toEqual([]);
  });

  test("an agent's home and its unregistered folders stay the agent's", () => {
    expect(rows({ listedProjects: new Set([HOME]) }, [HOME])).toEqual([]);
    expect(rows({ openPanels: [`project:${encodeURIComponent(MADE)}`] }, [])).toEqual([]);
  });

  test("shows the chat placed in it, once the folder is registered", () => {
    const topics = { boss: chat("boss", { projectPath: HOME, archived: true }), kid: chat("kid", { subagentOf: "topic:boss", listed: true }) };
    expect(rows({ topics }, [])).toEqual([]);
    expect([...agentTopicIds(topics)].sort()).toEqual(["boss", "kid"]);
    // Same topics map: registering the folder alone must be seen.
    const [project] = rows({ topics, listedProjects: new Set([MADE]) }, [MADE]);
    expect(project?.children?.map((c) => c.id)).toEqual(["kid"]);
    expect([...agentTopicIds(topics)]).toEqual(["boss"]);
  });
});
