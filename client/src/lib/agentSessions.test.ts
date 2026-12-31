/**
 * Agent sessions: the criterion (an agent's home folder), the grouping by
 * agent with sub-agents under their parent, the state at work, and the rule
 * that agent homes leave the sidebar's project list.
 *
 * @covers TOPIC-02, AGENTS-NOW-02
 */
import { describe, test, expect } from "bun:test";
import { agentOfPath, agentSessionName, agentTerminalIds, agentTotals, groupAgentSessions, isErrorText, registryIdOf, underRegistry } from "./agentSessions";
import { buildSidebarItems } from "./buildSidebarItems";
import type { TerminalSessionInfo, Topic } from "../types";

const H = "/Users/me";
const topic = (id: string, projectPath: string, extra: Partial<Topic> = {}): Topic =>
  ({
    id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "", icon: "",
    createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z", archived: false, projectPath, ...extra,
  }) as Topic;

describe("agentOfPath", () => {
  test("reads the agent from the folder", () => {
    expect(agentOfPath(`${H}/.topics/agents/jarvis`)).toBe("jarvis");
    expect(agentOfPath(`${H}/.topics/agents/jarvis/workspace/posta/`)).toBe("jarvis");
    expect(agentOfPath(`${H}/.topics/agents/gtm`)).toBe("gtm");
    expect(agentOfPath(`${H}/.topics/agents/gtm/sub`)).toBe("gtm");
    // The folder of the homes, and the app's own data next to it, are nobody's.
    expect(agentOfPath(`${H}/.topics/agents`)).toBeNull();
    expect(agentOfPath(`${H}/.topics/workspace/generale`)).toBeNull();
  });
  test("a normal project is not an agent's", () => {
    expect(agentOfPath(`${H}/Projects/acme`)).toBeNull();
    expect(agentOfPath(`${H}/.topics/agents-old/jarvis`)).toBeNull();
    expect(agentOfPath(undefined)).toBeNull();
  });
});

describe("groupAgentSessions", () => {
  const topics = {
    a: topic("a", `${H}/.topics/agents/jarvis`, { updatedAt: "2026-11-08T09:00:00.000Z" }),
    b: topic("b", `${H}/.topics/agents/jarvis`),
    c: topic("c", `${H}/.topics/agents/gtm`),
    sub: topic("sub", `${H}/.topics/agents/jarvis`, { subagentOf: "topic:a" }),
    old: topic("old", `${H}/.topics/agents/jarvis`, { archived: true }),
    p: topic("p", `${H}/Projects/acme`),
  };

  test("groups by agent, sub-agents under the parent, archived and projects out", () => {
    const groups = groupAgentSessions(topics, new Set(), new Set());
    expect(groups.map((g) => [g.id, g.name])).toEqual([["jarvis", "Jarvis"], ["gtm", "Visione"]]);
    const jarvis = groups[0];
    expect(jarvis.total).toBe(3);
    expect(jarvis.sessions.map((s) => s.topic.id)).toEqual(["a", "b"]);
    expect(jarvis.sessions[0].children.map((s) => s.topic.id)).toEqual(["sub"]);
    expect(agentTotals(groups)).toEqual({ working: 0, pending: 0, waiting: 0 });
  });

  test("a session waiting on its own work is `pending`, counted apart from the ones at work (BGVIS-10)", () => {
    const groups = groupAgentSessions(topics, new Set(["c"]), new Set(), new Set(), [], new Set(["b"]));
    const all = groups.flatMap((g) => g.sessions);
    expect(all.find((n) => n.topic.id === "b")?.state).toBe("pending");
    expect(agentTotals(groups)).toEqual({ working: 1, pending: 1, waiting: 0 });
  });

  test("state: working and waiting rise the session and the agent to the top", () => {
    const groups = groupAgentSessions(topics, new Set(["c"]), new Set(["b"]));
    expect(groups.map((g) => g.id)).toEqual(["jarvis", "gtm"]);
    expect(groups[0].state).toBe("waiting");
    expect(groups[0].sessions[0].topic.id).toBe("b");
    expect(groups[1].state).toBe("working");
    expect(agentTotals(groups)).toEqual({ working: 1, pending: 0, waiting: 1 });
  });

  test("a sub-agent at work counts for its parent's agent", () => {
    const groups = groupAgentSessions(topics, new Set(["sub"]), new Set());
    expect(groups[0].id).toBe("jarvis");
    expect(groups[0].working).toBe(1);
    expect(agentTotals(groups).working).toBe(1);
  });
});

describe("group order and errors", () => {
  test("waiting first, then working, then the rest; errors counted per agent", () => {
    const topics = {
      j: topic("j", `${H}/.topics/agents/jarvis`),
      v: topic("v", `${H}/.topics/agents/gtm`),
      x: topic("x", `${H}/.topics/agents/ops`),
    };
    const groups = groupAgentSessions(topics, new Set(["x"]), new Set(["v"]), new Set(["j"]));
    expect(groups.map((g) => g.id)).toEqual(["gtm", "ops", "jarvis"]);
    expect(groups[2].errors).toBe(1);
    expect(groups[2].sessions[0].error).toBe(true);
    expect(groups[1].name).toBe("ops");
  });
  test("a provider failure is an error, a normal reply is not", () => {
    expect(isErrorText('API 400: {"type":"error"}')).toBe(true);
    expect(isErrorText("⚠ API Error: overloaded")).toBe(true);
    expect(isErrorText("Fatto, PR aperta")).toBe(false);
  });
});

describe("agentSessionName", () => {
  const titles = { "1000000000000000001": "#canale-prova", "100000000000000000@g.us": "Gruppo di prova" };
  test("raw channel ids take the channel title; cli gets words; the rest stays", () => {
    expect(agentSessionName("Gruppo 1000000000000000001", titles, "Jarvis da terminale")).toBe("#canale-prova");
    expect(agentSessionName("WhatsApp, gruppo 100000000000000000@g.us", titles, "T")).toBe("Gruppo di prova");
    expect(agentSessionName("Gruppo 999", titles, "T")).toBe("Gruppo 999");
    expect(agentSessionName("cli", titles, "Jarvis da terminale")).toBe("Jarvis da terminale");
    expect(agentSessionName("WhatsApp, cli", titles, "Jarvis da terminale")).toBe("Jarvis da terminale");
    expect(agentSessionName("#lotto-siti", titles, "T")).toBe("#lotto-siti");
  });
});

describe("agentSessionName by channel key", () => {
  const titles = { "7": "#chat", "7:a": "#chat > a", "7:b": "#chat > b" };
  test("two topics of one chat get different names from their keys", () => {
    expect(agentSessionName("Gruppo 7", titles, "T", "canale:7:a")).toBe("#chat > a");
    expect(agentSessionName("Gruppo 7", titles, "T", "canale:7:b")).toBe("#chat > b");
    expect(agentSessionName("Gruppo 7", titles, "T", "canale:7")).toBe("#chat");
    expect(agentSessionName("Gruppo 7", titles, "T", "topic:56ba58a2")).toBe("#chat");
  });
});

describe("buildSidebarItems leaves agent homes out of the project list", () => {
  test("no project row for an agent's folder, even open or in the workspace", () => {
    const topics = { a: topic("a", `${H}/.topics/agents/jarvis`), p: topic("p", `${H}/Projects/acme`) };
    const items = buildSidebarItems({
      topics,
      workspaceProjects: [`${H}/.topics/agents/jarvis`, `${H}/Projects/acme`],
      browserContexts: [],
      showArchived: false,
      openPanels: [`project:${encodeURIComponent(`${H}/Projects/acme`)}`, `project:${encodeURIComponent(`${H}/.topics/agents/jarvis`)}`],
      pinnedIds: new Set([`project:${H}/.topics/agents/gtm`]),
    });
    const projects = items.filter((i) => i.type === "project").map((i) => i.projectPath);
    expect(projects).toEqual([`${H}/Projects/acme`]);
  });

  test("an agent session open as a tab, pinned or lit does NOT show in the normal list", () => {
    const topics = {
      a: topic("a", `${H}/.topics/agents/gtm`),
      sub: topic("sub", `${H}/Projects/acme`, { subagentOf: "topic:a" }),
      n: topic("n", `${H}/Projects/acme`),
    };
    const items = buildSidebarItems({
      topics, browserContexts: [], showArchived: false,
      openPanels: ["a", "sub", "n"], pinnedIds: new Set(["a"]),
    });
    const all = JSON.stringify(items);
    expect(all).not.toContain('"id":"a"');
    expect(all).not.toContain('"id":"sub"');
    expect(all).toContain('"id":"n"');
  });
});

const term = (id: string, parentSessionKey: string | null, extra: Partial<TerminalSessionInfo> = {}): TerminalSessionInfo =>
  ({ id, name: id, createdAt: "2026-11-08T10:00:00.000Z", cwd: `${H}/Projects/acme-night/x`, command: "claude", clients: 0, type: "claude-code", parentSessionKey, ...extra }) as TerminalSessionInfo;

describe("terminal sub-agents of an agent's chat", () => {
  const topics = {
    a: topic("a", `${H}/.topics/agents/jarvis`, { updatedAt: "2026-11-08T08:00:00.000Z" }),
    b: topic("b", `${H}/.topics/agents/jarvis`, { updatedAt: "2026-11-08T09:00:00.000Z" }),
    gone: topic("gone", `${H}/.topics/agents/jarvis`, { archived: true }),
    n: topic("n", `${H}/Projects/acme`),
  };
  const terminals = [
    term("t1", "topic:a"),
    term("t1kid", "t1"),
    term("t2", "topic:gone"),
    term("mine", "topic:n"),
    term("loose", null),
  ];

  test("belong to the agent: the chat's terminals, theirs, and those of an archived chat", () => {
    expect([...agentTerminalIds(topics, terminals)].sort()).toEqual(["t1", "t1kid", "t2"]);
  });

  test("sit under the chat that opened them; an archived chat's stay at the agent's top", () => {
    const [jarvis] = groupAgentSessions(topics, new Set(), new Set(), new Set(), terminals);
    const a = jarvis.sessions.find((s) => s.topic.id === "a")!;
    expect(a.terminals.map((t) => t.terminal.id)).toEqual(["t1"]);
    expect(a.terminals[0].children.map((t) => t.terminal.id)).toEqual(["t1kid"]);
    expect(jarvis.terminals.map((t) => t.terminal.id)).toEqual(["t2"]);
    expect(jarvis.total).toBe(5);
  });

  test("a terminal at work counts for the agent and lifts its chat above the others", () => {
    const groups = groupAgentSessions(topics, new Set(["t1"]), new Set(), new Set(), terminals);
    expect(groups[0].working).toBe(1);
    expect(agentTotals(groups).working).toBe(1);
    // «a» was updated before «b»: only its working terminal puts it first.
    expect(groups[0].sessions.map((s) => s.topic.id)).toEqual(["a", "b"]);
  });

  test("the sidebar leaves them out with their chat, and keeps a normal chat's terminal under it", () => {
    const items = buildSidebarItems({
      topics, terminalSessions: terminals, browserContexts: [], showArchived: false,
      openPanels: ["terminal:t1", "terminal:t2", "n"],
    });
    const all = JSON.stringify(items);
    expect(all).not.toContain('"id":"terminal:t1"');
    expect(all).not.toContain('"id":"terminal:t1kid"');
    expect(all).not.toContain('"id":"terminal:t2"');
    expect(all).toContain('"id":"terminal:mine"');
  });
});

describe("one agent, two ids", () => {
  // The registry calls the main agent `main`; its sessions know it by its folder.
  const agents = [{ id: "main", workspace: `${H}/.topics/agents/jarvis` }, { id: "gtm", workspace: `${H}/.topics/agents/gtm` }];

  test("its sessions stand under the registry's id, so it is listed once", () => {
    const groups = groupAgentSessions({ a: topic("a", `${H}/.topics/agents/jarvis`), b: topic("b", `${H}/.topics/agents/gtm`), c: topic("c", `${H}/.topics/agents/scout`) }, new Set(), new Set());
    expect(underRegistry(groups, agents).map((g) => g.id).sort()).toEqual(["gtm", "main", "scout"]);
    expect(groups.map((g) => g.id).sort()).toEqual(["gtm", "jarvis", "scout"]);
  });

  test("an old address by folder still names it; an agent the registry does not know keeps its own", () => {
    expect(["jarvis", "main", "gtm", "scout"].map((id) => registryIdOf(id, agents))).toEqual(["main", "main", "gtm", "scout"]);
    expect(registryIdOf("jarvis", [])).toBe("jarvis");
  });
});
