/**
 * The topic an agent job's turn runs in: the agent's workspace is applied, and an agent that left the registry fails with its id.
 * @covers SCHED-05
 * @covers PERMPOL-08
 */
import { describe, expect, test } from "bun:test";
import { buildAgentJobTopic, type AgentJobTopicDeps } from "./agent-job-topic";

const deps = (agents: Array<{ id: string; workspace: string }>): AgentJobTopicDeps => ({
  agents: () => agents,
  policyPin: (unsignedStart) => (unsignedStart ? "ask" : null),
  projectPathOf: (projectId) => (projectId === "p1" ? "/work/project" : null),
  slugify: (name) => name.toLowerCase(),
  newId: () => "abcdef12-0000",
  at: () => "2026-12-01T10:00:00.000Z",
});

describe("buildAgentJobTopic", () => {
  test("the chat of an agent job lives in that agent's workspace, not the project's", () => {
    const topic = buildAgentJobTopic(deps([{ id: "ada", workspace: "/agents/ada" }]), { name: "Nightly", projectId: "p1", agentId: "ada" });
    expect(topic.projectPath).toBe("/agents/ada");
    expect(topic.sessionKey).toBe("topic:abcdef12");
  });
  test("without an agent the project's path is used", () => {
    expect(buildAgentJobTopic(deps([]), { name: "Nightly", projectId: "p1" }).projectPath).toBe("/work/project");
  });
  test("the chat of a job started without the person is born with the policy it was judged under", () => {
    expect(buildAgentJobTopic(deps([]), { name: "Nightly", projectId: "p1", unsignedStart: "{}" })).toMatchObject({ permissionPolicy: "ask", autonomyLevel: "ask" });
    expect(buildAgentJobTopic(deps([]), { name: "Nightly", projectId: "p1", unsignedStart: null }).permissionPolicy).toBeUndefined();
  });
  test("an agent gone from the registry fails with its id and never falls back", () => {
    expect(() => buildAgentJobTopic(deps([]), { name: "Nightly", projectId: "p1", agentId: "gone" })).toThrow('Agent "gone"');
  });
});
