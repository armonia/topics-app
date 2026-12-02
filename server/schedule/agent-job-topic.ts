/**
 * The topic an agent job's turn runs in. An agent job's chat lives in that
 * agent's own workspace: that folder is what makes the chat the agent's
 * (resolveAgentIdForWorkspace). An agent that is no longer in the registry
 * fails the run with its id: the turn never falls back to another workspace.
 */
import type { Topic } from "../../shared/types";

export interface AgentJobTopicInput {
  name: string;
  projectId: string | null;
  agentId?: string;
}

export interface AgentJobTopicDeps {
  agents(): Array<{ id: string; workspace: string }>;
  projectPathOf(projectId: string): string | null | undefined;
  slugify(name: string): string;
  newId(): string;
  at(): string;
}

export function buildAgentJobTopic(deps: AgentJobTopicDeps, input: AgentJobTopicInput): Topic {
  let agentWorkspace: string | undefined;
  if (input.agentId) {
    agentWorkspace = deps.agents().find((a) => a.id === input.agentId)?.workspace;
    if (!agentWorkspace) throw new Error(`Agent "${input.agentId}" is not in the registry.`);
  }
  const id = deps.newId();
  const at = deps.at();
  const projectPath = agentWorkspace ?? (input.projectId ? deps.projectPathOf(input.projectId) ?? undefined : undefined);
  return {
    id, name: input.name, slug: deps.slugify(input.name), parentId: null, links: [], sessionKey: "topic:" + id.slice(0, 8),
    color: "#5865f2", icon: "MessageSquare", createdAt: at, updatedAt: at, archived: false, systemPrompt: "", contextFiles: [],
    pinnedMessages: [], sortOrder: 0, provider: null,
    ...(projectPath ? { projectPath } : {}),
  };
}
